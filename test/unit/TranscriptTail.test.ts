import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';
import {
  TRANSCRIPT_SYNC_TAIL_MESSAGES,
  attachesBeforeLastMessage,
  bumpTranscriptEpoch,
  transcriptEpochOf,
  transcriptTailStart,
} from '../../src/sidebar/conversation/transcriptTail';
import { recordDisplayDiff } from '../../src/sidebar/conversation/displayDiffRecords';
import { runtimeToPersisted } from '../../src/sidebar/conversation/sessionTypes';
import {
  displayPersistMessages,
  displayTranscriptWindowById,
  indexedTranscriptRowsOf,
} from '../../src/sidebar/conversation/sessionProjections';
import { opClearMessages } from '../../src/sidebar/conversation/ConversationOps';
import { rememberQuestionRecord } from '../../src/sidebar/conversation/sessionQuestionRecords';
import { answerLoadOlderRows, handleLoadOlderRows } from '../../src/sidebar/olderTranscriptRows';
import { SessionSyncRowTracker } from '../../src/sidebar/sessionSyncRowTracker';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import type { QuestionAnswerRecord } from '../../src/util/questionAnswers';

const userMsg = (i: number): ChatMessage => ({ role: 'user', content: `m${i}` });

const chatWith = (id: string, count: number): ConversationRuntime =>
  ({
    id,
    title: id,
    createdAt: 0,
    updatedAt: 0,
    messages: Array.from({ length: count }, (_, i) => userMsg(i)),
  }) as ConversationRuntime;

const toolChat = (id: string, toolCallId: string): ConversationRuntime =>
  ({
    ...chatWith(id, 0),
    messages: [
      { role: 'tool', content: 'ok', tool_call_id: toolCallId, name: 'read_file' },
      userMsg(1),
    ],
  }) as ConversationRuntime;

/** A chat whose last message is the tool row, so a row attached to it is a pure append. */
const chatEndingWithTool = (id: string, toolCallId: string): ConversationRuntime =>
  ({
    ...chatWith(id, 0),
    messages: [{ role: 'tool', content: 'ok', tool_call_id: toolCallId, name: 'read_file' }],
  }) as ConversationRuntime;

const answeredRecord = (): QuestionAnswerRecord =>
  ({ specs: [], answer: { skipped: true, answers: [] } }) as QuestionAnswerRecord;

const diffFor = (toolCallId: string) => ({
  toolCallId,
  filePath: 'a.ts',
  hunks: [],
  isNew: false,
  isDeleted: false,
});

const sessionOf = (...conversations: ConversationRuntime[]): SidebarRuntime => ({
  activeConversationId: conversations[0]?.id ?? '',
  conversations,
  history: [],
});

describe('transcriptTailStart', () => {
  it('starts at 0 for chats up to the tail size, including exactly the tail size', () => {
    expect(transcriptTailStart(0)).toBe(0);
    expect(transcriptTailStart(TRANSCRIPT_SYNC_TAIL_MESSAGES)).toBe(0);
  });

  it('drops one message at tail + 1 and keeps the last tail-size messages', () => {
    expect(transcriptTailStart(TRANSCRIPT_SYNC_TAIL_MESSAGES + 1)).toBe(1);
    expect(transcriptTailStart(1000)).toBe(800);
  });
});

describe('bumpTranscriptEpoch', () => {
  it('seeds a chat never bumped from the clock and strictly increases on every bump', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const conv = chatWith('c1', 0);
      expect(transcriptEpochOf(conv)).toBe(1_000);
      bumpTranscriptEpoch(conv);
      const first = transcriptEpochOf(conv);
      bumpTranscriptEpoch(conv);
      expect(transcriptEpochOf(conv)).toBeGreaterThan(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is bumped by a clear', () => {
    const conv = chatWith('c1', 3);
    opClearMessages(conv);
    expect(transcriptEpochOf(conv)).toBeGreaterThan(0);
  });

  it('is bumped by a question record attached to a tool row before the last message', () => {
    const conv = toolChat('c1', 'call-1');
    const before = transcriptEpochOf(conv);
    rememberQuestionRecord(conv, 'call-1', answeredRecord());
    expect(transcriptEpochOf(conv)).toBeGreaterThan(before);
  });

  it('is not bumped by a question record for the latest tool row, a pure append', () => {
    const conv = toolChat('c1', 'call-1');
    conv.messages.push(userMsg(9));
    const before = transcriptEpochOf(conv);
    rememberQuestionRecord(conv, 'call-9', answeredRecord());
    expect(transcriptEpochOf(conv)).toBe(before);
    const latest = chatEndingWithTool('c2', 'call-2');
    const sameBefore = transcriptEpochOf(latest);
    rememberQuestionRecord(latest, 'call-2', answeredRecord());
    expect(transcriptEpochOf(latest)).toBe(sameBefore);
  });

  it('reads a never-bumped runtime from the clock once, then keeps that epoch', () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    try {
      const conv = chatWith('c1', 1);
      expect(transcriptEpochOf(conv)).toBe(5_000);
      vi.setSystemTime(9_000);
      expect(transcriptEpochOf(conv)).toBe(5_000);
      bumpTranscriptEpoch(conv);
      expect(transcriptEpochOf(conv)).toBeGreaterThan(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a diff for the latest tool row does not bump; a diff for an older one does', () => {
    const latest = chatEndingWithTool('c1', 'call-1');
    const before = transcriptEpochOf(latest);
    recordDisplayDiff(latest, diffFor('call-1'));
    expect(transcriptEpochOf(latest)).toBe(before);

    const older = toolChat('c2', 'call-2');
    older.messages.push(userMsg(9));
    const olderBefore = transcriptEpochOf(older);
    recordDisplayDiff(older, diffFor('call-2'));
    expect(transcriptEpochOf(older)).toBeGreaterThan(olderBefore);
  });

  it('a diff whose tool row is not written yet does not bump', () => {
    const conv = chatWith('c1', 2);
    const before = transcriptEpochOf(conv);
    recordDisplayDiff(conv, diffFor('call-later'));
    expect(transcriptEpochOf(conv)).toBe(before);
    expect(attachesBeforeLastMessage(conv.messages, 'call-later')).toBe(false);
  });

  it('keeps the epoch out of the persisted session', () => {
    const conv = { ...chatWith('c1', 1), transcriptEpoch: 7 } as ConversationRuntime;
    const persisted = runtimeToPersisted({
      activeConversationId: 'c1',
      conversations: [conv],
      history: [],
    });
    expect(persisted.conversations[0]).not.toHaveProperty('transcriptEpoch');
    expect(JSON.stringify(persisted)).not.toContain('transcriptEpoch');
  });
});

describe('row message indexes', () => {
  it('tags each row with the message it came from; markers at the end take the total', () => {
    const conv = chatWith('c1', 2);
    conv.displayNotices = [{ message: 'note', createdAt: 0, messageIndex: 1 }];
    const indexed = indexedTranscriptRowsOf(conv);
    expect(indexed.map(({ row, msgIndex }) => [row.role, msgIndex])).toEqual([
      ['user', 0],
      ['system', 1],
      ['user', 1],
    ]);
    conv.displayNotices = [{ message: 'end', createdAt: 0, messageIndex: 2 }];
    expect(indexedTranscriptRowsOf(conv).at(-1)?.msgIndex).toBe(2);
  });

  it('keeps msgIndex out of the persisted display messages', () => {
    const rows = displayPersistMessages([userMsg(0)]);
    expect(rows).toEqual([{ role: 'user', content: 'm0' }]);
  });
});

describe('displayTranscriptWindowById', () => {
  it('sends only the tail rows, with the window and epoch of each chat', () => {
    const total = TRANSCRIPT_SYNC_TAIL_MESSAGES + 5;
    const { messagesById, rowWindowById } = displayTranscriptWindowById(
      sessionOf(chatWith('big', total)),
      new Set(['big']),
    );
    expect(rowWindowById['big']).toEqual({
      firstMsg: 5,
      totalMsgs: total,
      epoch: transcriptEpochOf(sessionOf(chatWith('big', total)).conversations[0]!),
    });
    const rows = messagesById['big'] ?? [];
    expect(rows).toHaveLength(TRANSCRIPT_SYNC_TAIL_MESSAGES);
    expect(rows[0]?.msgIndex).toBe(5);
  });

  it('keeps every row of a chat within the tail', () => {
    const { messagesById, rowWindowById } = displayTranscriptWindowById(
      sessionOf(chatWith('small', 3)),
      new Set(['small']),
    );
    expect(messagesById['small']?.map((r) => r.msgIndex)).toEqual([0, 1, 2]);
    expect(rowWindowById['small']?.firstMsg).toBe(0);
  });
});

describe('answerLoadOlderRows', () => {
  const conv = (count: number, epoch = 0) => {
    const c = chatWith('c1', count);
    c.transcriptEpoch = epoch;
    return c;
  };
  const req = (beforeMsg: number, count: number, epoch = 0) => ({
    type: 'loadOlderRows' as const,
    conversationId: 'c1',
    beforeMsg,
    count,
    epoch,
  });

  it('answers the page [beforeMsg - count, beforeMsg)', () => {
    const reply = answerLoadOlderRows(conv(300), req(200, 100), undefined);
    expect(reply.error).toBeUndefined();
    expect(reply.firstMsg).toBe(100);
    expect(reply.totalMsgs).toBe(300);
    expect(reply.rows.map((r) => r.msgIndex)).toEqual(
      Array.from({ length: 100 }, (_, i) => 100 + i),
    );
  });

  it('clamps count to [1, 200]', () => {
    expect(answerLoadOlderRows(conv(300), req(300, 0), undefined).rows).toHaveLength(1);
    const big = answerLoadOlderRows(conv(300), req(300, 201), undefined);
    expect(big.rows).toHaveLength(200);
    expect(big.firstMsg).toBe(100);
  });

  it('refuses beforeMsg of -1 or total + 1 with a range error', () => {
    expect(answerLoadOlderRows(conv(10), req(-1, 5), undefined).error).toBe('range');
    expect(answerLoadOlderRows(conv(10), req(11, 5), undefined).error).toBe('range');
  });

  it('accepts beforeMsg equal to the total', () => {
    expect(answerLoadOlderRows(conv(10), req(10, 5), undefined).error).toBeUndefined();
  });

  it('refuses a stale epoch and an unknown chat', () => {
    const stale = answerLoadOlderRows(conv(10, 7), req(5, 5, 6), undefined);
    expect(stale.error).toBe('stale');
    expect(stale.rows).toEqual([]);
    expect(answerLoadOlderRows(undefined, req(5, 5), undefined).error).toBe('unknown-chat');
  });

  it('a stale request forgets the held rows and asks for a fresh tail', () => {
    const tracker = new SessionSyncRowTracker();
    tracker.recordSent({ c1: [{ role: 'user', content: 'x' }] }, () => 'sig');
    const streaming = new Set(['c1']);
    expect(tracker.omitsRows('c1', streaming, streaming, 'sig')).toBe(true);
    const post = vi.fn();
    const resync = vi.fn();
    const sidebar = sessionOf(conv(10, 7));
    handleLoadOlderRows(
      {
        sidebar: () => sidebar,
        attachments: { store: undefined, view: () => undefined },
        post,
        rows: tracker,
        resync,
      },
      req(5, 5, 6),
    );
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ error: 'stale' }));
    expect(resync).toHaveBeenCalledOnce();
    expect(tracker.omitsRows('c1', streaming, streaming, 'sig')).toBe(false);
  });
});

describe('range builds of the transcript rows', () => {
  /** Assistant turns that call a tool, then the tool rows, so a row needs the earlier turn's detail. */
  function callChat(): ConversationRuntime {
    const messages: ChatMessage[] = [];
    for (let turn = 0; turn < 6; turn++) {
      messages.push({
        role: 'assistant',
        content: `turn ${turn}`,
        tool_calls: [
          {
            id: `call-${turn}`,
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: `f${turn}.ts` }) },
          },
        ],
      });
      messages.push({
        role: 'tool',
        content: `result ${turn}`,
        tool_call_id: `call-${turn}`,
        name: 'read_file',
      });
      messages.push(userMsg(turn));
    }
    return { ...chatWith('c1', 0), messages } as ConversationRuntime;
  }

  it('builds exactly the rows of the filtered full build, with the tool targets they need', () => {
    const conv = callChat();
    const full = indexedTranscriptRowsOf(conv);
    for (const range of [
      { from: 0, to: conv.messages.length + 1 },
      { from: 4, to: 9 },
      { from: 7, to: conv.messages.length + 1 },
      { from: 0, to: 3 },
    ]) {
      expect(indexedTranscriptRowsOf(conv, range)).toEqual(
        full.filter(({ msgIndex }) => msgIndex >= range.from && msgIndex < range.to),
      );
    }
    // Message 4 is the tool row of turn 1; its assistant turn (3) sits before the range.
    const toolRow = indexedTranscriptRowsOf(conv, { from: 4, to: 5 }).find(
      ({ row }) => row.role === 'tool',
    );
    expect(toolRow?.row).toMatchObject({ toolTarget: 'f1.ts' });
  });

  it('does not read the content of a message outside the range', () => {
    const conv = callChat();
    const reads = new Set<number>();
    conv.messages = conv.messages.map((message, index) =>
      Object.defineProperty({ ...message }, 'content', {
        enumerable: true,
        get() {
          reads.add(index);
          return message.content;
        },
      }),
    );
    indexedTranscriptRowsOf(conv, { from: 10, to: 13 });
    expect([...reads].filter((index) => index < 10 || index >= 13)).toEqual([]);
    expect(reads.size).toBeGreaterThan(0);
  });
});
