import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';
import {
  TRANSCRIPT_SYNC_TAIL_MESSAGES,
  bumpTranscriptEpoch,
  transcriptEpochOf,
  transcriptTailStart,
} from '../../src/sidebar/conversation/transcriptTail';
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
  it('reads 0 for a chat never bumped and strictly increases on every bump', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const conv = chatWith('c1', 0);
      expect(transcriptEpochOf(conv)).toBe(0);
      bumpTranscriptEpoch(conv);
      const first = transcriptEpochOf(conv);
      bumpTranscriptEpoch(conv);
      expect(transcriptEpochOf(conv)).toBeGreaterThan(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is bumped by a clear and by a question record', () => {
    const conv = chatWith('c1', 3);
    opClearMessages(conv);
    const afterClear = transcriptEpochOf(conv);
    expect(afterClear).toBeGreaterThan(0);
    rememberQuestionRecord(conv, 'call-1', {
      specs: [],
      answer: { skipped: true, answers: [] },
    } as QuestionAnswerRecord);
    expect(transcriptEpochOf(conv)).toBeGreaterThan(afterClear);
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
    expect(rowWindowById['big']).toEqual({ firstMsg: 5, totalMsgs: total, epoch: 0 });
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
  const conv = (count: number, epoch?: number) => {
    const c = chatWith('c1', count);
    if (epoch !== undefined) c.transcriptEpoch = epoch;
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
    tracker.recordSent({ c1: [{ role: 'user', content: 'x' }] });
    const streaming = new Set(['c1']);
    expect(tracker.omitsRows('c1', streaming, streaming)).toBe(true);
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
    expect(tracker.omitsRows('c1', streaming, streaming)).toBe(false);
  });
});
