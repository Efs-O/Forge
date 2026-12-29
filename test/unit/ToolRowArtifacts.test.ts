import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import type {
  ConversationDisplayDiff,
  ConversationDisplayQuestionRecord,
} from '../../src/sidebar/conversation/sessionTypes';
import {
  countDisplayMessages,
  displayPersistMessages,
  displayTranscriptRows,
} from '../../src/sidebar/conversation/sessionProjections';
import { makeCallIdsUnique } from '../../src/agent/RoundToolDispatch';

function call(id: string, name: string, args: object): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function diff(toolCallId: string, filePath: string): ConversationDisplayDiff {
  return { toolCallId, filePath, hunks: [], isNew: false, isDeleted: false };
}

/** Two replies from an engine that numbers calls per reply: both say `call_0`. */
function perReplyIds(): ChatMessage[] {
  return [
    { role: 'user', content: 'edit both' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [call('call_0', 'edit_file', { path: 'src\\a.ts' })],
    },
    { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [call('call_0', 'edit_file', { path: 'src/b.ts' })],
    },
    { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
  ];
}

describe('tool rows with repeated call ids', () => {
  it('puts each diff only under the card for its own file', () => {
    const diffs = [diff('call_0', 'src/a.ts'), diff('call_0', 'src/b.ts')];
    const rows = displayPersistMessages(perReplyIds(), diffs);
    expect(rows.map((row) => `${row.role}:${row.role === 'diff' ? row.content : ''}`)).toEqual([
      'user:',
      'tool:',
      'diff:src/a.ts',
      'tool:',
      'diff:src/b.ts',
    ]);
    expect(countDisplayMessages(perReplyIds(), diffs)).toBe(
      rows.filter((row) => row.role !== 'tool').length,
    );
  });

  it('keeps an earlier read card free of a later edit with the same id', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'read_file', { path: 'a.ts' })],
      },
      { role: 'tool', name: 'read_file', tool_call_id: 'call_0', content: 'text' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'edit_file', { path: 'a.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
    ];
    const rows = displayPersistMessages(messages, [diff('call_0', 'a.ts')]);
    expect(rows.map((row) => row.role)).toEqual(['tool', 'tool', 'diff']);
  });

  it('shows the kept question record on the latest ask only', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: null, tool_calls: [call('call_0', 'ask_user', {})] },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call_0', content: 'first' },
      { role: 'assistant', content: null, tool_calls: [call('call_0', 'ask_user', {})] },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call_0', content: 'second' },
    ];
    const record: ConversationDisplayQuestionRecord['record'] = {
      specs: [],
      answer: { answers: [] },
    };
    const rows = displayTranscriptRows(messages, [], undefined, [{ toolCallId: 'call_0', record }]);
    expect(rows.map((row) => 'questionRecord' in row && row.questionRecord !== undefined)).toEqual([
      false,
      true,
    ]);
  });
});

describe('makeCallIdsUnique', () => {
  it('renames an id an earlier reply used, and duplicates within a reply', () => {
    const history = perReplyIds().slice(0, 3);
    const calls = [
      call('call_0', 'read_file', {}),
      call('call_1', 'read_file', {}),
      call('call_1', 'x', {}),
    ];
    makeCallIdsUnique(calls, history);
    const ids = calls.map((c) => c.id);
    expect(ids[0]).not.toBe('call_0');
    expect(ids[1]).toBe('call_1');
    expect(new Set(ids).size).toBe(3);
  });

  it('leaves fresh ids alone', () => {
    const calls = [call('call_abc', 'read_file', {})];
    makeCallIdsUnique(calls, perReplyIds());
    expect(calls[0].id).toBe('call_abc');
  });
});

describe('tool rows with repeated call ids, read after edit', () => {
  it('keeps a later verify read free of the edit diff', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'edit_file', { path: 'a.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'read_file', { path: 'a.ts' })],
      },
      { role: 'tool', name: 'read_file', tool_call_id: 'call_0', content: 'text' },
    ];
    const rows = displayPersistMessages(messages, [diff('call_0', 'a.ts')]);
    expect(rows.map((row) => row.role)).toEqual(['tool', 'diff', 'tool']);
  });
});

describe('tool rows with repeated call ids, no row that could write the file', () => {
  it('drops a diff rather than hang it under a read', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'read_file', { path: 'src/a.ts' })],
      },
      { role: 'tool', name: 'read_file', tool_call_id: 'call_0', content: 'text' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'edit_file', { path: 'src/b.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
    ];
    const rows = displayPersistMessages(messages, [diff('call_0', 'src/a.ts')]);
    expect(rows.map((row) => row.role)).toEqual(['tool', 'tool', 'diff']);
    const onlyRead = messages.slice(0, 2);
    expect(
      displayPersistMessages(onlyRead, [diff('call_0', 'src/a.ts')]).map((r) => r.role),
    ).toEqual(['tool', 'diff']);
    expect(countDisplayMessages(messages, [diff('call_0', 'src/a.ts')])).toBe(1);
  });
});

describe('a tool row without text', () => {
  it('draws no diff for it and leaves the badge count in step', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'edit' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_x', 'edit_file', { path: 'src/a.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_x', content: null },
    ];
    const diffs = [diff('call_x', 'src/a.ts')];
    const rows = displayPersistMessages(messages, diffs);
    expect(rows.some((row) => row.role === 'diff')).toBe(false);
    expect(countDisplayMessages(messages, diffs)).toBe(
      rows.filter((row) => row.role !== 'tool').length,
    );
  });
});

describe('a repeated id with one row without text', () => {
  function chat(): ChatMessage[] {
    return [
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'edit_file', { path: 'src/a.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: null },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_0', 'edit_file', { path: 'src/a.ts' })],
      },
      { role: 'tool', name: 'edit_file', tool_call_id: 'call_0', content: 'ok' },
    ];
  }

  it('shows the diff under the drawn sibling, not the undrawn row', () => {
    const diffs = [diff('call_0', 'src/a.ts')];
    const rows = displayPersistMessages(chat(), diffs);
    expect(rows.map((row) => row.role)).toEqual(['tool', 'diff']);
    expect(countDisplayMessages(chat(), diffs)).toBe(1);
  });

  it('gives a question record to the drawn ask_user row', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: null, tool_calls: [call('call_0', 'ask_user', {})] },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call_0', content: 'first' },
      { role: 'assistant', content: null, tool_calls: [call('call_0', 'ask_user', {})] },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call_0', content: null },
    ];
    const record: ConversationDisplayQuestionRecord = {
      toolCallId: 'call_0',
      record: { specs: [], answer: { answers: [] } },
    };
    const rows = displayTranscriptRows(messages, [], undefined, [record]);
    const withRecord = rows.filter((row) => row.role === 'tool' && row.questionRecord);
    expect(withRecord).toHaveLength(1);
  });
});
