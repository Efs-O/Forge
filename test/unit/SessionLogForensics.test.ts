import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';

const { fakeHome, streamModelChatCompletion } = vi.hoisted(() => {
  // `vi.hoisted` runs before static imports, so load these builtins here.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('path') as typeof import('path');
  return {
    fakeHome: { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-forensics-')) },
    streamModelChatCompletion: vi.fn(),
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { runToolCallingLoop } from '../../src/agent/ToolCallingLoop';
import { ArchivedSessions } from '../../src/sidebar/conversation/ArchivedSessions';
import { SessionLogger } from '../../src/sidebar/conversation/SessionLogger';
import { appendUserPrompt } from '../../src/sidebar/transcriptMutations';
import { deliverBackgroundExitNotice } from '../../src/sidebar/backgroundExitNotice';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

const id = 'forensics-session';
const sessions = path.join(fakeHome.dir, '.forge', 'sessions');

function rows(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(path.join(sessions, `${id}.jsonl`), 'utf8')
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// The fake home is this file's own temp folder; nothing else removes it.
afterAll(() => fs.rmSync(fakeHome.dir, { recursive: true, force: true }));

describe('session log forensics', () => {
  beforeEach(() => {
    fs.rmSync(path.join(fakeHome.dir, '.forge'), { recursive: true, force: true });
    streamModelChatCompletion.mockReset();
  });

  afterEach(() => {
    fs.rmSync(path.join(fakeHome.dir, 'archive-test'), { recursive: true, force: true });
  });

  it('writes an invalid summary reason into the compaction_attempt row', () => {
    const logger = new SessionLogger(id, 'title', 'm1');
    const base = { attemptId: 'a1', trigger: 'auto', usedTokens: 1, maxTokens: 2 };
    logger.logCompactionAttempt({ ...base, phase: 'start', decisionTokens: 340 }, 'm1');
    logger.logCompactionAttempt(
      {
        ...base,
        phase: 'finished',
        outcome: 'failed',
        category: 'invalid-summary',
        invalidSummary: {
          invalid_reason: 'missing-sections',
          missing_sections: ['Next', 'Errors'],
          written_chars: 4_210,
        },
      },
      'm1',
    );
    const [start, finished] = rows().filter((row) => row['type'] === 'compaction_attempt');
    expect(start).not.toHaveProperty('invalid_reason');
    expect(start).toHaveProperty('decision_tokens', 340);
    expect(finished).toMatchObject({
      invalid_reason: 'missing-sections',
      missing_sections: ['Next', 'Errors'],
      written_chars: 4_210,
    });
    expect(finished).not.toHaveProperty('invalidSummary');
  });

  it('logs sorted offered tool names only when the request tool set changes', async () => {
    const logger = new SessionLogger(id, 'Forensics', 'model');
    let groupLoaded = false;
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (
        _url: string,
        _request: unknown,
        _model: unknown,
        handlers: {
          onDone: (reason: string | null) => void;
          onToolCalls: (calls: ToolCall[]) => void;
        },
      ) => {
        round += 1;
        if (round === 1) {
          handlers.onToolCalls([
            {
              id: 'load',
              type: 'function',
              function: { name: 'load_tool_group', arguments: '{"group":"memory"}' },
            },
          ]);
          handlers.onDone('tool_calls');
        } else handlers.onDone('stop');
      },
    );

    const run = () =>
      runToolCallingLoop({
        resolveBaseUrl: async () => 'http://localhost',
        model: { name: 'model' },
        messages: [{ role: 'user', content: 'go' }],
        getToolDefinitions: () => [
          { type: 'function', function: { name: 'read_file' } },
          ...(groupLoaded ? [{ type: 'function', function: { name: 'recall' } }] : []),
          { type: 'function', function: { name: 'load_tool_group' } },
        ],
        dispatchToolCalls: async () => {
          groupLoaded = true;
        },
        onToolsOffered: (names: readonly string[]) => logger.logToolsOffered(names, 'model'),
        signal: new AbortController().signal,
        maxRounds: 4,
        nativeTools: true,
      } as never);

    await run();
    round = 0;
    await run();

    const offered = rows().filter((row) => row['type'] === 'tools_offered');
    expect(offered).toHaveLength(2);
    expect(offered.map((row) => row['names'])).toEqual([
      ['load_tool_group', 'read_file'],
      ['load_tool_group', 'read_file', 'recall'],
    ]);
    expect(offered.every((row) => /^[0-9a-f]{12}$/u.test(String(row['hash'])))).toBe(true);
    expect(offered[0]?.['hash']).not.toBe(offered[1]?.['hash']);

    new SessionLogger(id, 'Forensics', 'model').logToolsOffered(
      ['recall', 'read_file', 'load_tool_group'],
      'model',
    );
    expect(rows().filter((row) => row['type'] === 'tools_offered')).toHaveLength(3);
  });

  it('writes one text_tool_calls row per round whose text gave tool calls', () => {
    const logger = new SessionLogger(id, 'Forensics', 'model');
    logger.logTextToolCalls(['remember', 'read_file'], ['remember'], 'model');
    logger.logTextToolCalls(['remember'], ['remember'], 'model');
    const textRows = rows().filter((row) => row['type'] === 'text_tool_calls');
    // No dedupe: unlike `tools_offered`, every round that called is a row.
    expect(textRows).toHaveLength(2);
    expect({ ...textRows[0], timestamp_ms: undefined }).toEqual({
      type: 'text_tool_calls',
      names: ['remember', 'read_file'],
      unlisted: ['remember'],
      timestamp_ms: undefined,
      model: 'model',
    });
    expect(typeof textRows[1]?.['timestamp_ms']).toBe('number');
  });

  it.each([
    {
      label: 'a repeated read-only call',
      toolName: 'list_memories',
      arguments: '{}',
      result: 'memory keys',
      repeatedCalls: 2,
      warnedCallId: 'call_2',
      expected:
        '[Forge warning: this read-only tool call and result repeat round 1. ' +
        'Act on the result you already have or change approach.]\nmemory keys',
    },
    {
      label: 'a repeated failure',
      toolName: 'read_file',
      arguments: '{"path":"a"}',
      result: 'Error: unavailable',
      repeatedCalls: 3,
      warnedCallId: 'call_3',
      expected:
        '[Forge warning: 3 failed read_file calls in a row on a. ' +
        'Read the error: it says what is wrong. Change the arguments or stop.]\nError: unavailable',
    },
  ])('writes the guard warning into the tool row for $label', async (scenario) => {
    const logger = new SessionLogger(id, 'Forensics', 'model');
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (
        _url: string,
        _request: unknown,
        _model: unknown,
        handlers: {
          onDone: (reason: string | null) => void;
          onToken: (text: string) => void;
          onToolCalls: (calls: ToolCall[]) => void;
        },
      ) => {
        round++;
        if (round <= scenario.repeatedCalls) {
          handlers.onToolCalls([
            {
              id: `call_${round}`,
              type: 'function',
              function: { name: scenario.toolName, arguments: scenario.arguments },
            },
          ]);
          handlers.onDone('tool_calls');
        } else {
          handlers.onToken('done');
          handlers.onDone('stop');
        }
      },
    );

    await runToolCallingLoop({
      resolveBaseUrl: async () => 'http://localhost',
      model: { name: 'model' },
      messages,
      getToolDefinitions: () =>
        [{ type: 'function', function: { name: scenario.toolName } }] as never,
      dispatchToolCalls: async (calls: ToolCall[], currentMessages: ChatMessage[]) => {
        for (const call of calls) {
          currentMessages.push({
            role: 'tool',
            name: scenario.toolName,
            tool_call_id: call.id,
            content: scenario.result,
          });
        }
      },
      onMessagesChanged: () => logger.flush(messages, 'model'),
      signal: new AbortController().signal,
      maxRounds: 5,
      nativeTools: true,
    } as never);

    const warnedRow = rows().find(
      (row) => row['role'] === 'tool' && row['tool_call_id'] === scenario.warnedCallId,
    );
    expect(warnedRow?.['content']).toBe(scenario.expected);
  });

  it('writes internal user rows and restores the flag from the session log', () => {
    const conversation: ConversationRuntime = {
      id,
      title: 'Forensics',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
    };
    deliverBackgroundExitNotice(
      {
        id: 'job-1',
        conversationId: id,
        command: 'node',
        args: [],
        durationMs: 1000,
        status: 'completed',
        exitCode: 0,
      } as never,
      () => true,
      (text, conversationId, _echoPrompt, internal) => {
        expect(conversationId).toBe(id);
        appendUserPrompt(conversation, text, undefined, { internal });
      },
      () => undefined,
    );
    new SessionLogger(id, 'Forensics', 'model', { workspacePath: 'C:/repo' }).flush(
      conversation.messages,
      'model',
    );
    const archive = new ArchivedSessions(
      path.join(fakeHome.dir, 'archive-test'),
      'C:/repo',
      sessions,
    );

    expect(archive.read(id)?.messages[0]).toMatchObject({
      role: 'user',
      content: expect.stringContaining('[Forge notice'),
      internal: true,
    });
    expect(rows().find((row) => row['role'] === 'user')?.['internal']).toBe(true);
  });

  it('records malformed arguments unchanged without repair metadata', () => {
    const raw = String.raw`{"path":"N:\vs code apps\Forge"}`;
    const call: ToolCall = {
      id: 'call-path',
      type: 'function',
      function: { name: 'read_file', arguments: raw },
    };
    const toolResult: ChatMessage = {
      role: 'tool',
      tool_call_id: call.id,
      name: call.function.name,
      content: '',
    };

    new SessionLogger(id, 'Forensics', 'model').flush(
      [{ role: 'assistant', content: null, tool_calls: [call] }, toolResult],
      'model',
    );

    const assistant = rows().find((row) => row['role'] === 'assistant');
    const loggedCall = (
      assistant?.['tool_calls'] as Array<Record<string, unknown>> | undefined
    )?.[0];
    expect(loggedCall).toMatchObject({
      raw_arguments: raw,
      input: {},
    });
    expect(rows().find((row) => row['role'] === 'tool')?.['argument_repair']).toBeUndefined();
  });

  it('reads legacy logs without these fields and ignores unknown event rows', () => {
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, `${id}.jsonl`),
      [
        { type: 'session_start', session_id: id, title: 'Legacy', workspace_path: 'C:/repo' },
        { type: 'tools_offered', names: ['read_file'], hash: '0123456789ab' },
        { role: 'user', content: 'old request' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n'),
    );
    const archive = new ArchivedSessions(
      path.join(fakeHome.dir, 'archive-test'),
      'C:/repo',
      sessions,
    );

    expect(archive.read(id)?.messages).toEqual([{ role: 'user', content: 'old request' }]);
  });
});
