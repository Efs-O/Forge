// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAskUserTool } from '../../src/tools/askUserTool';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import {
  createDefaultSession,
  sidebarSessionPersistedSchema,
} from '../../src/sidebar/conversation/sessionTypes';
import { displayTranscriptRows } from '../../src/sidebar/conversation/sessionProjections';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import type { QuestionAnswerRecord } from '../../src/util/questionAnswers';
import { mergeSyncedMessages } from '../../webview-ui/src/messageOps';
import { resetDisclosures } from '../../webview-ui/src/disclosureState';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const posted: unknown[] = [];
(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (msg: unknown) => void } }
).acquireVsCodeApi = () => ({ postMessage: (msg: unknown) => posted.push(msg) });

const React = await import('react');
const { ToolRow } = await import('../../webview-ui/src/components/ToolRow');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  posted.length = 0;
  resetDisclosures();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetDisclosures();
});

/**
 * The record a pre-2026-11-28 `ask_user` call left behind: the call was
 * `{prompt, options: ["Mono", "Sans"]}`, and the record shape it wrote is the
 * one still stored. It is built by hand rather than by the tool, because the
 * tool no longer accepts that call — a saved chat has to render it anyway.
 */
const LEGACY_RECORD: QuestionAnswerRecord = {
  specs: [
    {
      prompt: 'Which font?',
      multiSelect: false,
      options: [{ label: 'Mono' }, { label: 'Sans' }],
    },
  ],
  answer: { answers: [{ picks: [1] }] },
};

describe('answered question transcript record', () => {
  it('persists a card answer and skip, then renders the read-only summaries collapsed by default', async () => {
    const service = new UserQuestionService();
    const asked = vi.fn();
    service.addSink({ asked, answered: () => undefined, presentsLocally: () => true });
    const tool = makeAskUserTool(service);

    const answerPending = tool.handler(
      {
        questions: [
          {
            question: 'Which database?',
            options: [{ label: 'SQLite' }, { label: 'Postgres' }],
          },
          { question: 'Which cache?', options: [{ label: 'None' }, { label: 'Redis' }] },
        ],
      },
      { beforeMutate: () => undefined, conversationId: 'chat-1' },
    );
    const answerId = asked.mock.calls[0]![0].id as string;
    expect(
      service.answerStructured(answerId, {
        answers: [{ picks: [1], note: 'Use the managed instance.' }, { picks: [1] }],
      }),
    ).toBe(true);
    const answerResult = await answerPending;
    if (typeof answerResult === 'string' || !('questionRecord' in answerResult)) {
      throw new Error('ask_user did not return its structured answer record');
    }

    const skipPending = tool.handler(
      {
        questions: [
          {
            question: 'Choose a deployment window',
            options: [{ label: 'Morning' }, { label: 'Evening' }],
          },
        ],
      },
      { beforeMutate: () => undefined, conversationId: 'chat-1' },
    );
    const skipId = asked.mock.calls[1]![0].id as string;
    expect(service.skip(skipId)).toBe(true);
    const skipResult = await skipPending;
    if (typeof skipResult === 'string' || !('questionRecord' in skipResult)) {
      throw new Error('ask_user did not return its skipped record');
    }

    const session = createDefaultSession();
    const conversation = session.conversations[0]!;
    conversation.messages = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-legacy',
            type: 'function',
            function: {
              name: 'ask_user',
              arguments: JSON.stringify({ prompt: 'Which font?', options: ['Mono', 'Sans'] }),
            },
          },
        ],
      },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call-legacy', content: 'Sans' },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call-answer', content: answerResult.text },
      { role: 'tool', name: 'ask_user', tool_call_id: 'call-skip', content: skipResult.text },
    ];
    conversation.displayQuestionRecords = [
      { toolCallId: 'call-legacy', record: LEGACY_RECORD },
      { toolCallId: 'call-answer', record: answerResult.questionRecord },
      { toolCallId: 'call-skip', record: skipResult.questionRecord },
    ];

    const saved = sidebarSessionPersistedSchema.parse(runtimeToPersisted(session));
    expect(saved.conversations[0]?.display_question_records).toHaveLength(3);
    expect(
      saved.conversations[0]?.messages.every((message) => !('questionRecord' in message)),
    ).toBe(true);
    const restored = persistedToRuntime(saved.conversations[0]!);
    expect(restored.messages[2]?.content).toBe(answerResult.text);
    const displayRows = displayTranscriptRows(
      restored.messages,
      restored.displayDiffs,
      undefined,
      restored.displayQuestionRecords,
    );
    expect(displayRows.filter((row) => row.role === 'tool')).toMatchObject([
      // The old call: its arguments are read by the history reader, and its
      // record renders exactly as a new one does.
      { toolCallId: 'call-legacy', toolTarget: 'Which font?', questionRecord: LEGACY_RECORD },
      { toolCallId: 'call-answer', questionRecord: answerResult.questionRecord },
      { toolCallId: 'call-skip', questionRecord: skipResult.questionRecord },
    ]);

    const messages = mergeSyncedMessages([], displayRows);
    const tools = messages.filter((message) => message.role === 'tool');
    act(() =>
      root.render(
        React.createElement(
          'div',
          null,
          ...tools.map((message) => React.createElement(ToolRow, { key: message.id, message })),
        ),
      ),
    );

    const toggles = Array.from(container.querySelectorAll<HTMLButtonElement>('.tool-row-toggle'));
    expect(toggles).toHaveLength(3);
    expect(toggles.every((toggle) => toggle.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(container.querySelector('.question-review')).toBeNull();

    act(() => toggles[0]!.click());
    expect(container.textContent).toContain('Which font?');
    expect(container.textContent).toContain('Sans');

    act(() => toggles[1]!.click());
    expect(container.textContent).toContain('Which database?');
    expect(container.textContent).toContain('Postgres');
    expect(container.textContent).toContain('Use the managed instance.');
    expect(container.textContent).toContain('Which cache?');
    expect(container.textContent).toContain('Redis');
    expect(container.querySelector('.question-review-row')?.tagName).toBe('DIV');

    act(() => toggles[2]!.click());
    expect(container.textContent).toContain('Choose a deployment window');
    expect(container.textContent).toContain('Skipped');
  });
});
