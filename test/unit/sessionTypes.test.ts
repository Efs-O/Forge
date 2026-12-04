import type { Memento } from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  chatMessagesFromSlim,
  createDefaultSession,
  deriveTitle,
  displayTitle,
  HISTORY_KEY_LEGACY,
  loadSidebarSession,
  saveActiveConversationId,
  saveSidebarSession,
  runtimeToPersisted,
  SESSION_KEY_V1,
  sidebarSessionPersistedSchema,
  slimPersistMessages,
  UNTITLED_TITLE,
  isUntitled,
  upsertHistoryConversation,
} from '../../src/sidebar/conversation/sessionTypes';
import { slimMsgSchema } from '../../src/sidebar/conversation/slimPersist';
import {
  countDisplayMessages,
  displayPersistMessages,
  historyMetasFromSession,
} from '../../src/sidebar/conversation/sessionProjections';
import type { ChatMessage } from '../../src/llm/types';
import { collectCompactionUserMessages } from '../../src/sidebar/compaction/compactionUserContext';

function makeMemento(store: Record<string, unknown>): Memento {
  return {
    get: <T>(key: string, defaultValue?: T) => {
      const v = store[key];
      return v !== undefined ? (v as T) : defaultValue;
    },
    keys: () => [],
    update: (key: string, value: unknown) => {
      if (value === undefined) delete store[key];
      else store[key] = value;
    },
    setKeysForSync: () => {},
  } as unknown as Memento;
}

describe('sessionTypes', () => {
  it('persists and restores a worker chat opener id', () => {
    const session = createDefaultSession();
    session.conversations[0]!.opened_by = 'opener-1';

    const persisted = runtimeToPersisted(session);
    const restored = loadSidebarSession(makeMemento({ [SESSION_KEY_V1]: persisted }));

    expect(persisted.conversations[0]?.opened_by).toBe('opener-1');
    expect(restored.conversations[0]?.opened_by).toBe('opener-1');
  });

  it('keeps the open copy when a crash leaves the id in history too', () => {
    const session = createDefaultSession();
    const open = session.conversations[0]!;
    session.history = [{ ...open, title: 'stale archive' }];
    const loaded = loadSidebarSession(
      makeMemento({ [SESSION_KEY_V1]: runtimeToPersisted(session) }),
    );
    expect(loaded.conversations.map((item) => item.id)).toEqual([open.id]);
    expect(loaded.history).toEqual([]);
  });

  it('deriveTitle truncates long first lines', () => {
    expect(deriveTitle('hello')).toBe('hello');
    expect(deriveTitle('x'.repeat(60))).toBe('x'.repeat(60));
    expect(deriveTitle('x'.repeat(160))).toBe('x'.repeat(160));
    expect(deriveTitle('x'.repeat(161))).toBe(`${'x'.repeat(160)}…`);
  });

  it('deriveTitle falls back to the untitled placeholder on an empty line', () => {
    expect(deriveTitle('   ')).toBe(UNTITLED_TITLE);
  });

  it('treats current and legacy placeholders as untitled', () => {
    // Sessions on disk still carry the old string; the rename box must go on
    // opening empty for them rather than pre-filling a placeholder as a name.
    expect(isUntitled('Untitled chat')).toBe(true);
    expect(isUntitled('New chat')).toBe(true);
    expect(isUntitled('Chat')).toBe(true);
    expect(isUntitled('Chat about chat')).toBe(false);
    expect(isUntitled('fix the parser')).toBe(false);
  });

  it('displays legacy placeholders as the current one, leaving real titles alone', () => {
    expect(displayTitle('Chat')).toBe(UNTITLED_TITLE);
    expect(displayTitle('New chat')).toBe(UNTITLED_TITLE);
    expect(displayTitle('fix the parser')).toBe('fix the parser');
  });

  it('sidebarSessionPersistedSchema rejects invalid payloads', () => {
    expect(sidebarSessionPersistedSchema.safeParse(null).success).toBe(false);
    expect(sidebarSessionPersistedSchema.safeParse({}).success).toBe(false);
  });

  const toolCall = {
    id: 'call_1',
    type: 'function' as const,
    function: { name: 'ask_local_agent', arguments: '{}' },
  };

  // Tool activity used to be dropped at write time, so a reloaded conversation
  // showed no trace that the agent had called anything at all.
  it('slimPersistMessages retains tool_calls turns and tool results', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'ignored' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1', name: 'ask_local_agent' },
      { role: 'assistant', content: 'bye', reasoning: 'thoughts' },
    ];
    expect(slimPersistMessages(messages)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1', name: 'ask_local_agent' },
      { role: 'assistant', content: 'bye', reasoning: 'thoughts' },
    ]);
  });

  // A prompt sent WITH an attachment has array content. Keying the text
  // extraction off `role === 'tool'` meant it failed the string test and the
  // whole turn was dropped, so a reload lost what the user actually asked.
  it('slimPersistMessages keeps the text of a user turn sent with an image', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is in this screenshot?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ];
    const slim = slimPersistMessages(messages);
    expect(slim).toHaveLength(1);
    expect(slim[0].content).toContain('what is in this screenshot?');
    expect(slim[0].content).not.toContain('base64');
    expect(slim[0].content).toContain('NOT');
  });

  // The pixels are never persisted, so a restored view_image result that still
  // reads as a plain success invites the model to describe what it cannot see.
  it('slimPersistMessages marks a restored image tool result as no longer visible', () => {
    const messages: ChatMessage[] = [
      {
        role: 'tool',
        content: [
          { type: 'text', text: 'Loaded image stills/s03.png (image/png, 1 bytes).' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
        ],
        tool_call_id: 'call_2',
        name: 'view_image',
      },
    ];
    const slim = slimPersistMessages(messages);
    expect(slim[0].content).toContain('Loaded image stills/s03.png');
    expect(slim[0].content).toContain('view_image again');
    expect(slim[0].content).not.toContain('base64');
  });

  it('slimPersistMessages drops system and contentless turns with no tool_calls', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: null },
      { role: 'assistant', content: null, tool_calls: [] },
    ];
    expect(slimPersistMessages(messages)).toEqual([]);
  });

  it('slimPersistMessages keeps a reasoning-only assistant turn with null content', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        reasoning: 'The previous attempt established the cause.',
      },
    ];

    const persisted = slimPersistMessages(messages);
    expect(persisted).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning: 'The previous attempt established the cause.',
      },
    ]);
    expect(chatMessagesFromSlim(persisted)).toEqual(messages);
  });

  it('displayPersistMessages restores completed tool rows without raw unbounded output', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1' },
      { role: 'assistant', content: 'bye' },
    ];
    expect(displayPersistMessages(messages)).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'tool',
        content: 'tool → result',
        toolName: 'tool',
        toolCallId: 'call_1',
        toolResult: 'result',
        toolResultTotal: 6,
      },
      { role: 'assistant', content: 'bye' },
    ]);
  });

  it('links parallel tool rows and their diffs by call id and reuses the live detail label', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'edit-a',
            type: 'function',
            function: { name: 'edit_file', arguments: '{"path":"src/a.ts"}' },
          },
          {
            id: 'edit-b',
            type: 'function',
            function: { name: 'edit_file', arguments: '{"path":"docs/b.md"}' },
          },
        ],
      },
      { role: 'tool', content: 'edited a', tool_call_id: 'edit-a', name: 'edit_file' },
      { role: 'tool', content: 'edited b', tool_call_id: 'edit-b', name: 'edit_file' },
    ];
    const diffs = [
      { toolCallId: 'edit-a', filePath: 'src/a.ts', hunks: null, isNew: false, isDeleted: false },
      { toolCallId: 'edit-b', filePath: 'docs/b.md', hunks: null, isNew: false, isDeleted: false },
    ];

    expect(displayPersistMessages(messages, diffs)).toMatchObject([
      { role: 'tool', toolCallId: 'edit-a', toolTarget: 'a.ts' },
      { role: 'diff', toolCallId: 'edit-a', content: 'src/a.ts' },
      { role: 'tool', toolCallId: 'edit-b', toolTarget: 'b.md' },
      { role: 'diff', toolCallId: 'edit-b', content: 'docs/b.md' },
    ]);
  });

  it('keeps internal prompts for the model but omits them from the sidebar', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'visible request' },
      { role: 'user', content: 'internal resume instruction', internal: true },
      { role: 'assistant', content: 'visible answer' },
    ];
    expect(displayPersistMessages(messages)).toEqual([
      { role: 'user', content: 'visible request' },
      { role: 'assistant', content: 'visible answer' },
    ]);
    expect(chatMessagesFromSlim(slimPersistMessages(messages))).toEqual(messages);
  });

  it('round-trips the mid-turn marker through persistence', () => {
    const message: ChatMessage = { role: 'user', content: 'adjust the task', midTurn: true };
    const persisted = slimPersistMessages([message]);

    expect(
      sidebarSessionPersistedSchema.safeParse({
        activeConversationId: 'c1',
        conversations: [
          {
            id: 'c1',
            title: 'Chat',
            createdAt: 1,
            updatedAt: 1,
            messages: persisted,
          },
        ],
      }).success,
    ).toBe(true);
    expect(chatMessagesFromSlim(persisted)).toEqual([message]);
  });

  it('persists visible message creation times and tolerates older rows without them', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'question', createdAt: 1_700_000_000_000 },
      { role: 'assistant', content: 'answer', createdAt: 1_700_000_123_000 },
    ];
    const slim = slimPersistMessages(messages);

    expect(slim.map((message) => message.createdAt)).toEqual([
      1_700_000_000_000, 1_700_000_123_000,
    ]);
    expect(chatMessagesFromSlim(slim)).toEqual(messages);
    expect(displayPersistMessages(messages)).toEqual([
      { role: 'user', content: 'question', createdAt: 1_700_000_000_000 },
      { role: 'assistant', content: 'answer', createdAt: 1_700_000_123_000 },
    ]);

    const legacy = chatMessagesFromSlim([{ role: 'user', content: 'saved before timestamps' }]);
    expect(legacy).toEqual([{ role: 'user', content: 'saved before timestamps' }]);
    expect(displayPersistMessages(legacy)).toEqual([
      { role: 'user', content: 'saved before timestamps' },
    ]);
    expect(
      sidebarSessionPersistedSchema.safeParse({
        activeConversationId: 'c1',
        conversations: [
          {
            id: 'c1',
            title: 'Chat',
            createdAt: 1,
            updatedAt: 1,
            messages: [{ role: 'user', content: 'legacy row' }],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('restores a completed tool row and its file preview after session sync or reload', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'update the file' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'Wrote src/app.ts', tool_call_id: 'call_1', name: 'write_file' },
      { role: 'assistant', content: 'Updated.' },
    ];
    const diffs = [
      {
        toolCallId: 'call_1',
        filePath: 'src/app.ts',
        hunks: [
          { oldStart: 1, newStart: 1, lines: [{ kind: 'added' as const, text: 'export {};' }] },
        ],
        isNew: false,
        isDeleted: false,
      },
    ];
    const session = createDefaultSession();
    session.conversations[0]!.messages = messages;
    session.conversations[0]!.displayDiffs = diffs;

    const persisted = runtimeToPersisted(session);
    const restored = loadSidebarSession(makeMemento({ [SESSION_KEY_V1]: persisted }));
    expect(
      displayPersistMessages(
        restored.conversations[0]!.messages,
        restored.conversations[0]!.displayDiffs,
      ),
    ).toEqual([
      { role: 'user', content: 'update the file' },
      {
        role: 'tool',
        content: 'write_file → Wrote src/app.ts',
        toolName: 'write_file',
        toolCallId: 'call_1',
        toolResult: 'Wrote src/app.ts',
        toolResultTotal: 16,
      },
      {
        role: 'diff',
        content: 'src/app.ts',
        toolCallId: 'call_1',
        diffHunks: [{ oldStart: 1, newStart: 1, lines: [{ kind: 'added', text: 'export {};' }] }],
        diffIsNew: false,
        diffIsDeleted: false,
      },
      { role: 'assistant', content: 'Updated.' },
    ]);
  });

  // Each round of a multi-round turn owns a reasoning bubble. Dropping the
  // reasoning-bearing tool-call turns collapsed them all to the final round's
  // the moment the turn ended and SESSION_SYNC rebuilt the transcript.
  it('displayPersistMessages keeps a reasoning-only tool-call turn as an empty-content row', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [toolCall], reasoning: 'round 1 thinking' },
      { role: 'tool', content: 'result', tool_call_id: 'call_1' },
      { role: 'assistant', content: 'done', reasoning: 'round 2 thinking' },
    ];
    expect(displayPersistMessages(messages)).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', reasoning: 'round 1 thinking' },
      {
        role: 'tool',
        content: 'tool → result',
        toolName: 'tool',
        toolCallId: 'call_1',
        toolResult: 'result',
        toolResultTotal: 6,
      },
      { role: 'assistant', content: '', reasoning: 'round 2 thinking' },
      { role: 'assistant', content: 'done' },
    ]);
  });

  it('keeps final-round reasoning in a Thinking row instead of hiding it behind the answer', () => {
    expect(
      displayPersistMessages([
        {
          role: 'assistant',
          content: 'Finished the update.',
          reasoning: 'Checking the result first.',
        },
      ]),
    ).toEqual([
      { role: 'assistant', content: '', reasoning: 'Checking the result first.' },
      { role: 'assistant', content: 'Finished the update.' },
    ]);
  });

  it('keeps commentary from a reasoning turn that also called a tool', () => {
    expect(
      displayPersistMessages([
        {
          role: 'assistant',
          content: 'Now the docs — index.html control grids and README.',
          reasoning: 'Checking what remains.',
          tool_calls: [toolCall],
        },
      ]),
    ).toEqual([
      { role: 'assistant', content: '', reasoning: 'Checking what remains.' },
      {
        role: 'assistant',
        content: 'Now the docs — index.html control grids and README.',
      },
    ]);
  });

  it('displayPersistMessages never emits null content to the webview', () => {
    const rows = displayPersistMessages([
      { role: 'assistant', content: null, tool_calls: [toolCall], reasoning: 'r' },
    ]);
    expect(rows.every((r) => typeof r.content === 'string')).toBe(true);
  });

  it('chatMessagesFromSlim restores tool fields for the agent loop', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1', name: 'ask_local_agent' },
    ];
    expect(chatMessagesFromSlim(slimPersistMessages(messages))).toEqual(messages);
  });

  // The background-job reply route recognises a job's exit wake by this marker,
  // so it has to survive a reload: a chat that restarts between the notice and
  // the wake must still answer the sender, not treat the turn as the owner's.
  it('keeps the delivered-prompt origin of a user turn across the slim round trip', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: '[Forge notice — not a message from the user] Background job exec-1 finished.',
        createdAt: 1_700_000_000_000,
        internal: true,
        origin: { kind: 'background-exit', jobId: 'exec-1' },
      },
    ];
    const slim = slimPersistMessages(messages);
    expect(slim).toEqual([
      expect.objectContaining({ origin: { kind: 'background-exit', jobId: 'exec-1' } }),
    ]);
    expect(slimMsgSchema.safeParse(slim[0]).success).toBe(true);
    expect(chatMessagesFromSlim(slim)).toEqual(messages);
    // A chat message from another chat carries its own origin, and a typed turn
    // carries none.
    expect(
      chatMessagesFromSlim(
        slimPersistMessages([{ role: 'user', content: 'hi', origin: { kind: 'chat' } }]),
      ),
    ).toEqual([{ role: 'user', content: 'hi', origin: { kind: 'chat' } }]);
    expect(
      chatMessagesFromSlim(
        slimPersistMessages([{ role: 'user', content: 'typed by the owner' }]),
      ).at(-1)?.origin,
    ).toBeUndefined();
  });

  it('closes an in-flight tool call as unknown when a session reloads', () => {
    const session = createDefaultSession();
    session.conversations[0]!.messages.push(
      { role: 'user', content: 'run the test' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
    );
    const store: Record<string, unknown> = { [SESSION_KEY_V1]: runtimeToPersisted(session) };

    const restored = loadSidebarSession(makeMemento(store));
    expect(restored.conversations[0]!.messages).toEqual([
      { role: 'user', content: 'run the test' },
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      {
        role: 'tool',
        content: expect.stringContaining('result is unknown'),
        tool_call_id: 'call_1',
        name: 'ask_local_agent',
      },
    ]);
  });

  it('round-trips the compaction window through persistence', () => {
    const s = createDefaultSession();
    s.conversations[0]!.messages.push(
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    );
    s.conversations[0]!.compaction = { summary: 'earlier work', fromIndex: 2 };

    const persisted = runtimeToPersisted(s);
    expect(persisted.conversations[0]!.compaction).toEqual({
      summary: 'earlier work',
      fromIndex: 2,
    });
    expect(sidebarSessionPersistedSchema.safeParse(persisted).success).toBe(true);

    const store: Record<string, unknown> = { [SESSION_KEY_V1]: persisted };
    const restored = loadSidebarSession(makeMemento(store));
    expect(restored.conversations[0]!.compaction).toEqual({
      summary: 'earlier work',
      fromIndex: 2,
    });
    // The transcript itself must come back whole — compaction is not a deletion.
    expect(restored.conversations[0]!.messages).toHaveLength(2);
  });

  it('restores every compaction divider boundary from durable session state', () => {
    const session = createDefaultSession();
    const conversation = session.conversations[0]!;
    conversation.messages = [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'first result' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: 'second result' },
    ];
    conversation.compaction = {
      summary: 'earlier work',
      fromIndex: 4,
      generation: 2,
      dividers: [
        { generation: 1, fromIndex: 2, source: 'auto' },
        { generation: 2, fromIndex: 4, source: 'manual' },
      ],
    };

    const restored = loadSidebarSession(
      makeMemento({ [SESSION_KEY_V1]: runtimeToPersisted(session) }),
    );

    expect(restored.conversations[0]!.compaction?.dividers).toEqual([
      { generation: 1, fromIndex: 2, source: 'auto' },
      { generation: 2, fromIndex: 4, source: 'manual' },
    ]);
  });

  // 1fead540 gave the first request a 12k allowance and left the reader at 4k,
  // so every compacted chat with a long first request (scheduled jobs) was
  // quarantined as corrupt on the next reload.
  it('loads the longest first request the compaction writer keeps', () => {
    const userMessages = collectCompactionUserMessages(undefined, [
      { role: 'user', content: 'x'.repeat(20_000) },
    ]);
    expect(userMessages[0]!.length).toBeGreaterThan(12_000);
    const session = createDefaultSession();
    session.conversations[0]!.messages = [{ role: 'user', content: 'hi' }];
    session.conversations[0]!.compaction = {
      summary: 'Goal: finish.',
      fromIndex: 1,
      generation: 1,
      userMessages,
    };

    const restored = loadSidebarSession(
      makeMemento({ [SESSION_KEY_V1]: runtimeToPersisted(session) }),
    );

    expect(restored.conversations[0]!.id).toBe(session.conversations[0]!.id);
    expect(restored.conversations[0]!.compaction?.userMessages).toEqual(userMessages);
  });

  it('round-trips structured replacement context without aliasing its arrays', () => {
    const session = createDefaultSession();
    session.conversations[0]!.compaction = {
      summary: 'Goal: finish. Next: test.',
      fromIndex: 4,
      generation: 2,
      userMessages: ['original request', 'later decision'],
      recordedActions: [
        {
          kind: 'command',
          key: 'command:npm run ci',
          outcome: 'ok',
          line: '- ran `npm run ci` → exit 0',
        },
      ],
      repoState: '\n\nWORKING TREE: clean',
      memoryKeys: ['release-plan', 'pending-migration'],
    };

    const persisted = runtimeToPersisted(session);
    const restored = loadSidebarSession(makeMemento({ [SESSION_KEY_V1]: persisted }));
    expect(restored.conversations[0]!.compaction).toEqual(session.conversations[0]!.compaction);
    expect(restored.conversations[0]!.compaction?.userMessages).not.toBe(
      persisted.conversations[0]!.compaction?.userMessages,
    );
    expect(restored.conversations[0]!.compaction?.recordedActions).not.toBe(
      persisted.conversations[0]!.compaction?.recordedActions,
    );
  });

  // Records written before the schema widened must still load.
  it('sidebarSessionPersistedSchema accepts pre-migration records', () => {
    const legacy = {
      activeConversationId: 'c1',
      conversations: [
        {
          id: 'c1',
          title: 'Chat',
          createdAt: 1,
          updatedAt: 2,
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'yo', reasoning: 'r' },
          ],
        },
      ],
    };
    const parsed = sidebarSessionPersistedSchema.safeParse(legacy);
    expect(parsed.success).toBe(true);
    expect(chatMessagesFromSlim(parsed.data!.conversations[0]!.messages)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'yo', reasoning: 'r' },
    ]);
  });

  it('runtimeToPersisted round-trips slim messages', () => {
    const s = createDefaultSession();
    s.conversations[0].messages.push(
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b', reasoning: 'c' },
    );
    const parsed = sidebarSessionPersistedSchema.parse(runtimeToPersisted(s));
    expect(parsed.conversations[0].messages).toEqual([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b', reasoning: 'c' },
    ]);
  });

  it('persists external CLI sessions with their Forge conversation', () => {
    const session = createDefaultSession();
    session.conversations[0].cli_sessions = {
      'claude-code': 'claude-session',
      codex: 'codex-thread',
    };
    const persisted = sidebarSessionPersistedSchema.parse(runtimeToPersisted(session));
    const store: Record<string, unknown> = { [SESSION_KEY_V1]: persisted };
    const loaded = loadSidebarSession(makeMemento(store));
    expect(loaded.conversations[0].cli_sessions).toEqual(session.conversations[0].cli_sessions);
  });

  it('persists active time and provider token totals', () => {
    const session = createDefaultSession();
    const conv = session.conversations[0];
    conv.active_time_ms = 3_661_000;
    conv.input_tokens = 12_400;
    conv.output_tokens = 2_000;
    conv.last_input_tokens = 2_800;
    conv.last_output_tokens = 450;
    conv.model_request_count = 4;

    const loaded = loadSidebarSession(
      makeMemento({ [SESSION_KEY_V1]: runtimeToPersisted(session) }),
    );

    expect(loaded.conversations[0]).toMatchObject({
      active_time_ms: 3_661_000,
      input_tokens: 12_400,
      output_tokens: 2_000,
      last_input_tokens: 2_800,
      last_output_tokens: 450,
      model_request_count: 4,
    });
  });

  it('runtimeToPersisted includes archived history conversations', () => {
    const s = createDefaultSession();
    s.conversations[0].messages.push(
      { role: 'user', content: 'open chat' },
      { role: 'assistant', content: 'still open' },
    );
    upsertHistoryConversation(s, {
      id: 'archived-1',
      title: 'Archived chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { role: 'user', content: 'old prompt' },
        { role: 'assistant', content: 'old answer' },
      ],
    });

    const parsed = sidebarSessionPersistedSchema.parse(runtimeToPersisted(s));
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history?.[0]?.messages).toEqual([
      { role: 'user', content: 'old prompt' },
      { role: 'assistant', content: 'old answer' },
    ]);
  });

  it('historyMetasFromSession hides reopened conversations', () => {
    const s = createDefaultSession();
    const archived = {
      id: 'conv-1',
      title: 'Previous chat',
      createdAt: 1,
      updatedAt: 3,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'world' },
      ] satisfies ChatMessage[],
    };

    upsertHistoryConversation(s, archived);
    expect(historyMetasFromSession(s)).toHaveLength(1);

    s.conversations.push({ ...archived, messages: [...archived.messages] });
    expect(historyMetasFromSession(s)).toHaveLength(0);
  });

  it('loadSidebarSession migrates legacy slim history into v1 without deleting its recovery copy', async () => {
    const slim = [{ role: 'assistant' as const, content: 'hello from disk' }];
    const store: Record<string, unknown> = {
      [HISTORY_KEY_LEGACY]: slim,
    };
    loadSidebarSession(makeMemento(store));

    await Promise.resolve();
    await Promise.resolve();
    expect(store[HISTORY_KEY_LEGACY]).toEqual(slim);
    expect(store[SESSION_KEY_V1]).toBeDefined();

    const parsed = sidebarSessionPersistedSchema.parse(store[SESSION_KEY_V1]);
    expect(parsed.conversations).toHaveLength(1);
    expect(parsed.conversations[0].messages).toContainEqual({
      role: 'assistant',
      content: 'hello from disk',
    });
  });

  it('invalid v1 without legacy returns fresh default-shaped session', () => {
    const store: Record<string, unknown> = {
      [SESSION_KEY_V1]: { bad: true },
    };
    const rt = loadSidebarSession(makeMemento(store));
    expect(rt.conversations).toHaveLength(1);
    expect(rt.activeConversationId).toBe(rt.conversations[0].id);
  });
});

describe('countDisplayMessages', () => {
  const toolCall = {
    id: 'call-1',
    type: 'function' as const,
    function: { name: 'edit_file', arguments: '{}' },
  };

  // Every branch displayPersistMessages has: an internal prompt, a plain user
  // turn, a reasoning-only tool-call turn, a tool result with a file preview
  // hanging off it, a split answer-after-thought turn, and a turn whose content
  // is parts rather than a string.
  const transcript: ChatMessage[] = [
    { role: 'user', content: 'hidden', internal: true },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, reasoning: 'planning', tool_calls: [toolCall] },
    { role: 'tool', content: 'ok', tool_call_id: 'call-1', name: 'edit_file' },
    { role: 'assistant', content: 'answer', reasoning: 'thought' },
    { role: 'user', content: [{ type: 'text', text: 'with parts' }] },
    { role: 'assistant', content: 'plain' },
  ];

  const diffs = [
    { toolCallId: 'call-1', filePath: 'a.ts', hunks: null, isNew: false, isDeleted: false },
  ];

  /**
   * The badge count is derived independently of the rows now, so this is the
   * only thing keeping the two in step. If a branch is added to
   * `displayPersistMessages` and not to `countDisplayMessages`, tab badges
   * start disagreeing with the transcript and nothing else would say so.
   */
  it('agrees with the rows displayPersistMessages actually emits', () => {
    const rows = displayPersistMessages(transcript, diffs).filter((m) => m.role !== 'tool');
    expect(countDisplayMessages(transcript, diffs)).toBe(rows.length);
  });

  it('counts the diff rows a tool result drags along, and no tool rows', () => {
    const withDiff = countDisplayMessages(transcript, diffs);
    const withoutDiff = countDisplayMessages(transcript, []);
    expect(withDiff - withoutDiff).toBe(1);
  });
});

describe('active conversation pointer', () => {
  it('survives a save that never touched the transcript blob', async () => {
    const store = new Map<string, unknown>();
    const memento = {
      get: (key: string) => store.get(key),
      update: (key: string, value: unknown) => {
        store.set(key, value);
        return Promise.resolve();
      },
    } as unknown as Memento;

    const session = createDefaultSession();
    const second = { ...session.conversations[0]!, id: 'second', messages: [] };
    session.conversations.push(second);
    // The save is deliberately left in flight: the pointer write below is the
    // interleaving this test is about. Awaiting the returned promise settles
    // both writes instead of guessing how long the chain needs.
    const saving = saveSidebarSession(memento, session);

    // A tab switch writes only this - the 16 MB blob beside it still names the
    // conversation that was active before the switch.
    saveActiveConversationId(memento, 'second');

    await saving;

    expect(loadSidebarSession(memento).activeConversationId).toBe('second');
  });

  it('falls back to the blob when the pointer names a conversation that is gone', async () => {
    const store = new Map<string, unknown>();
    const memento = {
      get: (key: string) => store.get(key),
      update: (key: string, value: unknown) => {
        store.set(key, value);
        return Promise.resolve();
      },
    } as unknown as Memento;

    const session = createDefaultSession();
    // Same as above: the save stays in flight across the pointer write, and
    // awaiting its promise settles both.
    const saving = saveSidebarSession(memento, session);
    saveActiveConversationId(memento, 'closed-since');

    await saving;

    expect(loadSidebarSession(memento).activeConversationId).toBe(session.conversations[0]!.id);
  });
});
