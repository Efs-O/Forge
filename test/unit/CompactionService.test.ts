import { describe, expect, it, vi } from 'vitest';
import {
  RESUME_PROMPT,
  RETAINED_TAIL_MAX_CHARS,
  runCompaction,
  runMidTurnCompaction,
  selectCompactionSplit,
  type CompactionDeps,
} from '../../src/sidebar/compaction/CompactionService';
import {
  buildSummaryPrompt,
  SUMMARY_PROMPT_CLOSING,
  unusableSummaryReason,
} from '../../src/sidebar/compaction/compactionPrompt';
import {
  collectWrittenFiles,
  recordedActionsBlock,
  renderRecordedActionsBlock,
} from '../../src/sidebar/compaction/compactionLedger';
import {
  applyCompactionWindow,
  messageCostChars,
} from '../../src/sidebar/compaction/compactionWindow';
import type { ChatMessage } from '../../src/llm/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { transcriptEpochOf } from '../../src/sidebar/conversation/transcriptTail';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import { displayTranscriptRows } from '../../src/sidebar/conversation/sessionProjections';
import { mergeSyncedMessages } from '../../webview-ui/src/messageOps';
import type {
  CompactionAttemptLogEntry,
  CompactionLogEntry,
} from '../../src/sidebar/conversation/SessionLogger';
import { PromptIncompleteError, type PromptRunOptions } from '../../src/sidebar/PromptRun';
import {
  CompactionFailure,
  compactionFailureCategory,
  type CompactionFailureCategory,
} from '../../src/sidebar/compaction/compactionFailure';
import { opClearMessages } from '../../src/sidebar/conversation/ConversationOps';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import {
  activateLazyGroup,
  isLazyGroupActive,
  recordLazyGroupTool,
  resetLazyToolGroups,
  resultSchemaToolNames,
  lazyToolGroupTestState,
} from '../support/stateStores';

function conv(messages: ChatMessage[]): ConversationRuntime {
  return { id: 'c1', title: 't', messages, createdAt: 0, updatedAt: 0 } as ConversationRuntime;
}

interface Harness {
  deps: CompactionDeps;
  posted: HostToWebview[];
  busyDuringSummary: boolean;
  released: boolean;
  promptOptions?: PromptRunOptions;
}

function harness(
  conversation: ConversationRuntime,
  summarize: (deps: { released: () => boolean }) => Promise<string>,
): Harness {
  const state: Harness = {
    posted: [],
    busyDuringSummary: false,
    released: false,
    deps: undefined as unknown as CompactionDeps,
  };
  let busy = false;
  state.deps = {
    lazyToolGroups: lazyToolGroupTestState,
    post: (msg) => state.posted.push(msg),
    getConversation: (conversationId) =>
      conversationId === conversation.id ? conversation : undefined,
    persistSession: () => undefined,
    postSessionSync: () => undefined,
    invalidateExactTokenBudget: () => undefined,
    postTokenBudget: () => undefined,
    isStreaming: () => false,
    beginCompaction: () => {
      busy = true;
      return () => {
        busy = false;
        state.released = true;
      };
    },
    runPromptToMarkdown: async (_text, _conversationId, options) => {
      state.busyDuringSummary = busy;
      state.promptOptions = options;
      return summarize({ released: () => state.released });
    },
    currentLocalTime: () => 'test local time',
  };
  return state;
}

/**
 * A summary long enough to clear `runCompaction`'s plausibility floor.
 *
 * That floor rejects short candidates because a model under the agent persona
 * answered a summarization request with a 117-char tool call, which would then
 * have become the conversation's working context.
 */
const long = (label: string): string =>
  `Goal: ${label}
State: recorded. ${'detail. '.repeat(30)}
Next: continue.
Files: src/a.ts.
Constraints: none recorded.
Errors: none recorded.
Reference: none recorded.`;

describe('selectCompactionSplit', () => {
  it('keeps the last user turn verbatim and summarizes only what precedes it', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: 'working on it' },
    ];
    const split = selectCompactionSplit(messages);
    expect(split?.tailStart).toBe(2);
    expect(split?.summarize.map((m) => m.content)).toEqual(['first task', 'did the first task']);
  });

  it('refuses to retain a tail over the char cap', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'x'.repeat(RETAINED_TAIL_MAX_CHARS + 1) },
    ];
    const split = selectCompactionSplit(messages);
    expect(split?.tailStart).toBe(messages.length);
  });

  it('summarizes a complete tool exchange when its full result exceeds the tail cap', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'inspect the generated report' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"report.txt"}' },
          },
        ],
      },
      { role: 'tool', content: 'x'.repeat(120_000), tool_call_id: 'read' },
    ];

    const split = selectCompactionSplit(messages);
    expect(split?.tailStart).toBe(messages.length);
    expect(split?.summarize.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
    ]);
  });

  it('does not retain so much that nothing is left to summarize', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'only task' },
      { role: 'assistant', content: 'done' },
    ];
    const split = selectCompactionSplit(messages);
    expect(split?.tailStart).toBe(messages.length);
  });

  it('returns null below the minimum summarizable history', () => {
    expect(selectCompactionSplit([{ role: 'user', content: 'hello' }])).toBeNull();
  });

  it('keeps assistant tool-call turns available to the summary', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: '1',
            type: 'function',
            function: { name: 'write_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      { role: 'tool', content: 'file written' },
    ]);

    expect(prompt).toContain('Tool calls: write_file');
    expect(prompt).toContain('file written');
  });
});

describe('unusableSummaryReason', () => {
  // Measured: under the agent persona the model answered a summarization
  // request with this exact shape, 117 characters, which capSummary accepted
  // and which would then have BEEN the conversation's working context.
  it('rejects a tool call returned in place of a summary', () => {
    expect(
      unusableSummaryReason('{ "tool": "read_file", "arguments": { "path": "UPGRADES_PLAN.md" } }'),
    ).toBe('too-short');
    const path = 'a'.repeat(300);
    expect(
      unusableSummaryReason(`{ "tool": "read_file", "arguments": { "path": "${path}" } }`),
    ).toBe('tool-call');
  });

  it('rejects a fenced JSON block, bare JSON, and anything too short to be a summary', () => {
    const value = 'b'.repeat(300);
    expect(unusableSummaryReason('```json\n{"a": "' + value + '"}\n```')).toBe('fenced-json');
    expect(unusableSummaryReason(`["${value}"]`)).toBe('json');
    expect(unusableSummaryReason('Goal: ship it.')).toBe('too-short');
    expect(unusableSummaryReason('')).toBe('too-short');
  });

  // Found stored as an 817-message conversation's working context on
  // 2026-08-22, from qwen3.8. Length alone caught that instance; the shape must
  // catch it at any length — at the head, which is where a call that answers
  // the summarization request sits. Prose that quotes one is a different case,
  // covered below.
  it('rejects a non-JSON tool call at any length', () => {
    const real =
      '<tool_call>\n<function=git_log>\n<parameter=max_entries>\n5\n</parameter>\n</function>\n</tool_call>';
    expect(unusableSummaryReason(real)).toBe('too-short');
    expect(unusableSummaryReason([real, real, real, real].join('\n'))).toBe('xml-tool-call');
  });

  it('accepts real prose that merely mentions a tool', () => {
    expect(unusableSummaryReason(long('Goal: finish the read_file fix'))).toBeUndefined();
  });

  // 2026-11-14: three valid summaries of 40,387, 42,954 and 13,446 characters
  // were thrown away because the conversation they summarized quoted a tool
  // call, and the shape check read the whole text rather than its head.
  it('accepts a long summary that quotes a tool call in its body', () => {
    const gateRow = '{"type":"gate","tool":"read_file","arguments":{"path":"~/.ssh/known_hosts"}}';
    const quoted = long('fix the gate').replace(
      'Reference: none recorded.',
      `Reference: the gate row verbatim: ${gateRow}.`,
    );
    expect(quoted.indexOf('"tool":')).toBeGreaterThan(200);
    expect(unusableSummaryReason(quoted)).toBeUndefined();
  });

  it('accepts a long summary whose tail carries a stray tool call', () => {
    const call = `{ "tool": "read_file", "arguments": { "path": "${'a'.repeat(300)}" } }`;
    expect(unusableSummaryReason(`${long('fix the gate')}\n${call}`)).toBeUndefined();
  });

  it('still rejects a tool call that begins the candidate after a short preamble', () => {
    const call = `{ "tool": "read_file", "arguments": { "path": "${'a'.repeat(300)}" } }`;
    expect(unusableSummaryReason(`Sure — here it is:\n\n${call}`)).toBe('tool-call');
  });

  it('accepts prose that quotes the XML tool-call syntax further in', () => {
    const xml = 'the syntax the parser rejects is <tool_call><function=git_log>'.repeat(6);
    const quoted = long('fix the gate').replace('Reference: none recorded.', `Reference: ${xml}.`);
    expect(unusableSummaryReason(quoted)).toBeUndefined();
  });
});

describe('summary prompt anchoring', () => {
  it('always asks for Next, so RESUME_PROMPT cannot point at a missing section', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, [
      { role: 'user', content: 'do the thing' },
    ]);

    expect(prompt).toContain('ALWAYS include Next');
    expect(prompt).toContain('nothing pending');
    expect(prompt).toContain(
      'Use all seven headings: Goal, State, Next, Files, Constraints, Errors, Reference.',
    );
    expect(prompt).toContain('In Reference, copy concrete data from the conversation exactly');
    expect(prompt).toContain('never pad it or copy whole files');
    // The blanket "omit empty sections" is what removed Next from a finished
    // task's summary and sent the resumed agent hunting for it.
    expect(prompt).not.toContain('omit empty sections');
  });

  it('requires every heading and repeats the list after the transcript', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, [
      { role: 'user', content: 'do the thing' },
    ]);

    // Reference went missing from a 225K-token summary while every rule sat
    // before the transcript and only Next said ALWAYS.
    expect(prompt).toContain('Every heading is required even when its section is empty');
    expect(prompt.endsWith(SUMMARY_PROMPT_CLOSING)).toBe(true);
    expect(SUMMARY_PROMPT_CLOSING).toContain(
      'Goal, State, Next, Files, Constraints, Errors, Reference.',
    );
    expect(prompt.indexOf('do the thing')).toBeLessThan(prompt.indexOf('End of conversation.'));
  });

  it('keeps the first user message outside the truncated transcript', () => {
    const goal = 'the animations are broken - dublin is cloudy but shows a sun';
    const messages: ChatMessage[] = [
      { role: 'user', content: goal },
      // Far more than the source cap, so a head/tail slice would cut the goal.
      { role: 'tool', content: 'x'.repeat(60000) },
      { role: 'user', content: 'still broken' },
    ];

    const prompt = buildSummaryPrompt('test local time', undefined, messages);

    expect(prompt).toContain('ORIGINAL REQUEST');
    expect(prompt).toContain(goal);
  });

  it('puts host-recorded command evidence ahead of an oversized transcript', () => {
    const prompt = buildSummaryPrompt(
      'test local time',
      undefined,
      [{ role: 'tool', content: 'x'.repeat(60000) }],
      '**Commands run (recorded by Forge, not written by the model):**\n- ran `download krea2` → exit 0; output evidence: Downloaded krea2_turbo_fp8_scaled.safetensors',
    );

    expect(prompt).toContain('HOST-RECORDED ACTION OUTCOMES');
    expect(prompt).toContain('Downloaded krea2_turbo_fp8_scaled.safetensors');
  });
});

describe('recorded file facts', () => {
  const call = (name: string, args: Record<string, unknown>) => ({
    id: name,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  });

  it("reads every changed file off the tool calls, including edit_file's path", () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('edit_file', { path: 'js/a.js' })],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('write_file', { path: 'index.html' })],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('move_file', { source: 'old.js', destination: 'new.js' })],
      },
      // Reads must NOT appear - this block is what CHANGED.
      { role: 'assistant', content: null, tool_calls: [call('read_file', { path: 'js/bg.js' })] },
    ];

    expect(collectWrittenFiles(messages)).toEqual(['js/a.js', 'index.html', 'old.js', 'new.js']);
  });

  it('survives a malformed arguments blob instead of losing the whole list', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'x', type: 'function', function: { name: 'edit_file', arguments: '{ truncated' } },
          call('edit_file', { path: 'js/b.js' }),
        ],
      },
    ];

    expect(collectWrittenFiles(messages)).toEqual(['js/b.js']);
  });

  it('emits nothing when the conversation changed no files', () => {
    expect(recordedActionsBlock([{ role: 'user', content: 'hello' }])).toBe('');
  });
});

describe('runCompaction repo snapshot', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: 'did the first task' },
    { role: 'user', content: 'second task' },
  ];

  it('derives the request cap from the available replacement budget', async () => {
    const c = conv([...messages]);
    c.active_model = 'strata';
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');

    expect(h.promptOptions).toMatchObject({
      modelName: 'strata',
      strictOutputTokens: true,
      alwaysStripThinking: true,
      requireComplete: true,
    });
    expect(h.promptOptions?.outputTokens).toBeGreaterThan(0);
    expect(h.promptOptions?.outputTokens).toBeLessThan(16_384);
  });

  it('keeps the current working-tree snapshot outside the model summary', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    h.deps.snapshotRepoState = async () => '\n\nWORKING TREE: 2 files changed';

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.repoState).toContain('WORKING TREE: 2 files changed');
    expect(c.compaction?.summary).not.toContain('WORKING TREE: 2 files changed');
  });

  it('lists stored memory keys after the cut, newest first kept, so recall has a key', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    const keys = Array.from({ length: 45 }, (_, i) => `key-${i}`);
    h.deps.listMemoryKeys = () => [...keys, 'x'.repeat(201)];

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    // The newest 40 that fit the persisted schema; an over-long key is left to list_memories.
    expect(c.compaction?.memoryKeys).toEqual(keys.slice(5));
    const window = applyCompactionWindow(c.messages, c.compaction);
    const context = window.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(context).toContain('key-44');
    expect(context).toContain('`list_memories` shows every key');
    expect(context).not.toContain('key-4,');
  });

  it('carries no memory block when nothing was remembered', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    h.deps.listMemoryKeys = () => [];

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.memoryKeys).toBeUndefined();
  });

  it('captures the snapshot before the summarization request, not after', async () => {
    const order: string[] = [];
    const c = conv([...messages]);
    const h = harness(c, async () => {
      order.push('summarize');
      return long('summary');
    });
    h.deps.snapshotRepoState = async () => {
      order.push('snapshot');
      return '';
    };

    await runCompaction(h.deps, c.id, { auto: true });
    expect(order).toEqual(['snapshot', 'summarize']);
  });

  it('still compacts when the snapshot is unavailable', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    h.deps.snapshotRepoState = async () => '';

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.summary).toContain('summary');
  });

  it('treats a rejecting injected snapshot as unavailable', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    h.deps.snapshotRepoState = async () => {
      throw new Error('injected snapshot failed');
    };

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.summary).toContain('summary');
    expect(h.posted.some((m) => m.type === 'generationStarted')).toBe(true);
  });

  it('compacts unchanged when no snapshot dep is wired at all', async () => {
    const c = conv([...messages]);
    const h = harness(c, async () => long('summary'));
    expect(h.deps.snapshotRepoState).toBeUndefined();

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
  });
});

describe('runCompaction after an automatic failure', () => {
  const history = (): ChatMessage[] => [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: 'did the first task' },
    { role: 'user', content: 'second task' },
  ];

  it('rearms a transient failure after a cooldown without counting internal nudges', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-04T12:00:00Z'));
    const c = conv(history());
    let calls = 0;
    const h = harness(c, async () => {
      calls++;
      if (calls <= 2) throw new Error('temporary provider connection failure');
      return long('recovered');
    });

    try {
      await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('failed');
      await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('failed');
      c.messages.push({ role: 'user', content: 'nudge', internal: true } as ChatMessage);
      await expect(runCompaction(h.deps, c.id, { auto: true, midTurn: true })).resolves.toBe(
        'skipped',
      );
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never holds back an explicit /compact', async () => {
    const c = conv(history());
    let calls = 0;
    const h = harness(c, async () => {
      calls++;
      return calls === 1 ? '' : long('summary');
    });

    await runCompaction(h.deps, c.id, { auto: true });
    await expect(runCompaction(h.deps, c.id, { auto: false })).resolves.toBe('compacted');
    expect(calls).toBe(2);
  });
});

describe('runCompaction recovery after automatic failures', () => {
  const recoveryHistory = (): ChatMessage[] => [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: 'did the first task' },
    { role: 'user', content: 'second task' },
    { role: 'assistant', content: 'working on it' },
  ];

  it.each([
    ['manual', { auto: false, trigger: 'sidebar' as const }],
    ['remote', { auto: false, trigger: 'remote' as const }],
  ])('a successful %s compaction clears the automatic failure limit', async (_name, options) => {
    const c = conv(recoveryHistory());
    let calls = 0;
    const h = harness(c, async () => {
      calls++;
      if (calls === 1) {
        throw new CompactionFailure('budget-refusal', 'host facts exceed available budget');
      }
      return long('recovered');
    });

    await expect(runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' })).resolves.toBe(
      'failed',
    );
    await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('compacted');
    await expect(runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' })).resolves.toBe(
      'compacted',
    );
    expect(calls).toBe(3);
  });

  it('suppresses deterministic refusal until context grows, then permits one bounded retry', async () => {
    const c = conv(recoveryHistory());
    let calls = 0;
    const h = harness(c, async () => {
      calls++;
      throw new CompactionFailure('budget-refusal', 'required facts do not fit');
    });
    h.deps.compactionMetrics = () => ({ max: 50_000 });

    await expect(runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' })).resolves.toBe(
      'failed',
    );
    await expect(runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' })).resolves.toBe(
      'skipped',
    );
    expect(calls).toBe(1);
    c.last_input_tokens = 2_000;
    await expect(
      runCompaction(h.deps, c.id, { auto: true, trigger: 'auto', midTurn: true }),
    ).resolves.toBe('failed');
    await expect(runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' })).resolves.toBe(
      'skipped',
    );
    expect(calls).toBe(2);
  });
});

describe('runCompaction', () => {
  it('keeps loaded lazy groups active after compaction', async () => {
    resetLazyToolGroups();
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    activateLazyGroup(c.id, 'media');
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');

    expect(c.compaction?.summary).not.toContain('Loaded optional tool groups');
    expect(isLazyGroupActive(c.id, 'media')).toBe(true);
    resetLazyToolGroups();
  });

  // The schemas of a result-schema group live only in a `load_tool_group`
  // result, which compaction summarises away, so the group must deactivate: the
  // model loads it again and gets its schemas again.
  it('deactivates a group whose schemas lived only in a load result', async () => {
    resetLazyToolGroups();
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    recordLazyGroupTool('notebook', 'read_notebook');
    activateLazyGroup(c.id, 'notebook', { schemasInResult: true });
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');

    expect(isLazyGroupActive(c.id, 'notebook')).toBe(false);
    expect(resultSchemaToolNames(c.id)).toEqual(new Set());
    resetLazyToolGroups();
  });

  it('pins a completed download in both the summary request and compacted context', async () => {
    const c = conv([
      { role: 'user', content: 'install Krea 2' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'download',
            type: 'function',
            function: {
              name: 'exec_command',
              arguments: JSON.stringify({ command: 'download krea2' }),
            },
          },
        ],
      },
      {
        role: 'tool',
        content: 'Downloaded krea2_turbo_fp8_scaled.safetensors\n[exit code: 0]',
        tool_call_id: 'download',
      },
      { role: 'assistant', content: 'Krea 2 is installed and verified.' },
      { role: 'user', content: 'continue' },
    ]);
    const h = harness(c, async () => long('summary'));
    const runPrompt = vi.fn<CompactionDeps['runPromptToMarkdown']>(async () => long('summary'));
    h.deps.runPromptToMarkdown = runPrompt;

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');

    expect(runPrompt.mock.calls[0]?.[0]).toContain('Downloaded krea2_turbo_fp8_scaled.safetensors');
    expect(renderRecordedActionsBlock(c.compaction?.recordedActions ?? [])).toContain(
      'Downloaded krea2_turbo_fp8_scaled.safetensors',
    );
    expect(RESUME_PROMPT).toBe('Continue the active task from the compacted context.');
  });

  it('associates its summary request with the compacted conversation', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    const h = harness(c, async () => long('summary'));
    const runPrompt = vi.fn(async () => long('summary'));
    h.deps.runPromptToMarkdown = runPrompt;

    await runCompaction(h.deps, c.id, { auto: true });

    expect(runPrompt).toHaveBeenCalledWith(
      expect.any(String),
      c.id,
      expect.objectContaining({
        systemPromptTemplate: 'summarize',
        alwaysStripThinking: true,
      }),
    );
  });

  it('preserves user decisions and host facts across repeated compactions', async () => {
    const c = conv([
      { role: 'user', content: 'build the music-video workflow' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'write',
            type: 'function',
            function: { name: 'write_file', arguments: '{"path":"workflow.json"}' },
          },
        ],
      },
      { role: 'tool', content: 'Wrote workflow.json', tool_call_id: 'write' },
      { role: 'assistant', content: 'Workflow created.' },
      { role: 'user', content: 'keep the walking-toward-camera version' },
      { role: 'assistant', content: 'Decision recorded.' },
    ]);
    const h = harness(c, async () => long('summary'));

    await runCompaction(h.deps, c.id, { auto: true });
    c.messages.push(
      { role: 'user', content: 'do not add a camera push' },
      { role: 'assistant', content: 'I will keep the camera fixed.' },
    );
    await runCompaction(h.deps, c.id, { auto: true });
    c.messages.push(
      { role: 'user', content: 'continue with that exact direction' },
      { role: 'assistant', content: 'Continuing.' },
    );
    await runCompaction(h.deps, c.id, { auto: true });

    expect(c.compaction?.generation).toBe(3);
    expect(c.compaction?.userMessages).toEqual([
      'build the music-video workflow',
      'keep the walking-toward-camera version',
      'do not add a camera push',
    ]);
    expect(renderRecordedActionsBlock(c.compaction?.recordedActions ?? [])).toContain(
      'workflow.json',
    );
    const modelContext = applyCompactionWindow(c.messages, c.compaction)
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n');
    expect(modelContext).toContain('build the music-video workflow');
    expect(modelContext).toContain('keep the walking-toward-camera version');
    expect(modelContext).toContain('do not add a camera push');
    expect(modelContext).toContain('continue with that exact direction');
  });

  const base: ChatMessage[] = [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: 'did the first task' },
    { role: 'user', content: 'second task' },
    { role: 'assistant', content: 'working on it' },
  ];

  it('refuses to store a tool call as the conversation summary', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    const h = harness(c, async () => '{ "tool": "read_file", "arguments": { "path": "a.md" } }');

    const outcome = await runCompaction(h.deps, c.id, { auto: true });

    expect(outcome).toBe('failed');
    expect(c.compaction).toBeUndefined();
  });

  it('a committed compaction bumps the transcript epoch, so held rows are re-sent', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    const h = harness(c, async () => long('summary'));
    const before = transcriptEpochOf(c);
    await expect(runCompaction(h.deps, c.id, { auto: false })).resolves.toBe('compacted');
    expect(transcriptEpochOf(c)).toBeGreaterThan(before);
  });

  it('advances the compaction count only on a successful compaction', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
    ]);
    // A failed compaction (unusable summary) leaves the count untouched.
    let usable = false;
    const h = harness(c, async () => (usable ? long('summary') : ''));
    await expect(runCompaction(h.deps, c.id, { auto: false })).resolves.toBe('failed');
    expect(c.compaction).toBeUndefined();

    // A skipped compaction (too little history) leaves the count untouched.
    const short = conv([{ role: 'user', content: 'only one message' }]);
    const hShort = harness(short, async () => long('summary'));
    await expect(runCompaction(hShort.deps, short.id, { auto: false })).resolves.toBe('skipped');
    expect(short.compaction).toBeUndefined();

    // A successful compaction advances the count to one.
    usable = true;
    await expect(runCompaction(h.deps, c.id, { auto: false })).resolves.toBe('compacted');
    expect(c.compaction?.generation).toBe(1);
  });

  it('appends the changed files even when the summarizer never mentions them', async () => {
    const c = conv([
      { role: 'user', content: 'fix the fetch' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: '1',
            type: 'function',
            function: { name: 'edit_file', arguments: JSON.stringify({ path: 'index.html' }) },
          },
        ],
      },
      { role: 'tool', content: 'edited' },
      { role: 'user', content: 'thanks' },
    ]);
    // The summary names nothing - exactly the case where the source cap hid the
    // file from the model. Measured on session 39c9bf42: 2 of 6 changed files.
    const h = harness(c, async () => long('Goal: fix the fetch'));

    await runCompaction(h.deps, c.id, { auto: true });

    const recorded = renderRecordedActionsBlock(c.compaction?.recordedActions ?? []);
    expect(recorded).toContain('index.html');
    expect(recorded).toContain('recorded by Forge');
  });

  it('records the cut point from the pre-await snapshot, not the later length', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => {
      // A turn that lands while the summary is still streaming. Reading
      // messages.length afterwards used to bury it behind the cut.
      c.messages.push({ role: 'user', content: 'raced prompt' });
      c.messages.push({ role: 'assistant', content: 'raced reply' });
      return long('summary of the first task');
    });

    const outcome = await runCompaction(h.deps, c.id, { auto: true });

    expect(outcome).toBe('compacted');
    expect(c.compaction).toMatchObject({
      summary: long('summary of the first task'),
      fromIndex: 2,
      generation: 1,
      userMessages: ['first task'],
    });
    const sent = applyCompactionWindow(c.messages, c.compaction);
    expect(sent.map((m) => m.content)).toContain('raced prompt');
    expect(sent.map((m) => m.content)).toContain('second task');
  });

  it('marks the conversation busy for the summarization and releases it after', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));

    await runCompaction(h.deps, c.id, { auto: true });

    expect(h.busyDuringSummary).toBe(true);
    expect(h.released).toBe(true);
    const types = h.posted.map((m) => m.type);
    expect(types).toContain('generationStarted');
    expect(types).toContain('done');
    expect(types.indexOf('generationStarted')).toBeLessThan(types.indexOf('done'));
  });

  it('reports a failed summarization and leaves the window untouched', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => {
      throw new Error('backend down');
    });

    const outcome = await runCompaction(h.deps, c.id, { auto: true });

    expect(outcome).toBe('failed');
    expect(c.compaction).toBeUndefined();
    expect(h.released).toBe(true);
    expect(h.posted.some((m) => m.type === 'done')).toBe(true);
    expect(h.posted.some((m) => m.type === 'error')).toBe(true);
  });

  it('emits started once and finished(compacted) after validation', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));
    const events: unknown[] = [];
    const deps: CompactionDeps = { ...h.deps, emitCompactionEvent: (event) => events.push(event) };

    expect(await runCompaction(deps, c.id, { auto: true, trigger: 'auto' })).toBe('compacted');
    expect(events).toEqual([
      { conversationId: c.id, phase: 'started', trigger: 'auto' },
      { conversationId: c.id, phase: 'finished', outcome: 'compacted', trigger: 'auto' },
    ]);
  });

  it('logs the compaction with the context measured BEFORE the counters are cleared', async () => {
    const c = conv([...base]);
    c.last_input_tokens = 44_000;
    c.last_output_tokens = 1_200;
    const h = harness(c, async () => long('summary'));
    const rows: CompactionLogEntry[] = [];
    let restored: ConversationRuntime | undefined;
    const deps: CompactionDeps = {
      ...h.deps,
      // The real wiring deletes both counters here. Doing the same in the test
      // is the point: reading them after this call would log 0, and the row
      // exists to carry the exact figure the server reported.
      invalidateExactTokenBudget: (target) => {
        delete target.last_input_tokens;
        delete target.last_output_tokens;
      },
      compactionMetrics: () => ({ max: 58_000, threshold: 0.8 }),
      logCompaction: (_target, entry) => rows.push(entry),
      persistSession: () => {
        const saved = runtimeToPersisted({
          conversations: [c],
          history: [],
          activeConversationId: c.id,
        });
        restored = persistedToRuntime(saved.conversations[0]!);
      },
    };

    expect(await runCompaction(deps, c.id, { auto: true, trigger: 'auto' })).toBe('compacted');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      generation: 1,
      usedTokens: 45_200,
      maxTokens: 58_000,
      threshold: 0.8,
      trigger: 'auto',
      fromIndex: c.compaction?.fromIndex,
    });
    expect(rows[0]?.summaryChars).toBe(c.compaction?.summary.length);
    expect(restored?.compaction?.summary).toBe(c.compaction?.summary);
    expect(restored?.compaction?.resumeNote?.usedTokens).toBe(45_200);
    expect(restored?.last_input_tokens).toBeUndefined();
    expect(restored?.last_output_tokens).toBeUndefined();
  });

  it('records the mid-turn decision token count on the attempt start row', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));
    const attempts: CompactionAttemptLogEntry[] = [];
    const deps: CompactionDeps = {
      ...h.deps,
      compactionMetrics: () => ({ max: 58_000, threshold: 0.85 }),
      logCompactionAttempt: (_target, entry) => attempts.push(entry),
    };

    expect(await runMidTurnCompaction(deps, c.id, 50_300)).toBe('compacted');
    expect(attempts[0]).toMatchObject({ phase: 'start', decisionTokens: 50_300 });
  });

  it('names the size at the cut in the notice, using the pre-invalidation figure', async () => {
    const c = conv([...base]);
    c.last_input_tokens = 44_000;
    c.last_output_tokens = 1_200;
    const h = harness(c, async () => long('summary'));
    const deps: CompactionDeps = {
      ...h.deps,
      invalidateExactTokenBudget: (target) => {
        delete target.last_input_tokens;
        delete target.last_output_tokens;
      },
      compactionMetrics: () => ({ max: 58_000 }),
    };

    expect(await runCompaction(deps, c.id, { auto: true })).toBe('compacted');
    expect(
      h.posted.some((m) => m.type === 'notice' && m.message.startsWith('Conversation compacted')),
    ).toBe(false);
    expect(c.displayNotices).toMatchObject([
      {
        message: `Conversation compacted at ${(45_200).toLocaleString()} / ${(58_000).toLocaleString()}. Chat history is unchanged.`,
        messageIndex: c.messages.length,
      },
    ]);
  });

  it('omits the size when the model has no configured window', async () => {
    const c = conv([...base]);
    c.last_input_tokens = 44_000;
    const h = harness(c, async () => long('summary'));
    const deps: CompactionDeps = { ...h.deps, compactionMetrics: () => ({ max: 0 }) };

    expect(await runCompaction(deps, c.id, { auto: true })).toBe('compacted');
    expect(
      h.posted.some((m) => m.type === 'notice' && m.message.startsWith('Conversation compacted')),
    ).toBe(false);
    expect(c.displayNotices).toMatchObject([
      {
        message: 'Conversation compacted. Chat history is unchanged.',
        messageIndex: c.messages.length,
      },
    ]);
  });

  it('appends the compaction notice before persistSession and postSessionSync, and renders once on reload and subsequent sync', async () => {
    const c = conv([...base]);
    c.last_input_tokens = 44_000;
    const h = harness(c, async () => long('summary'));
    const noticesAtPersist: number[] = [];
    const noticesAtSync: number[] = [];
    const deps: CompactionDeps = {
      ...h.deps,
      compactionMetrics: () => ({ max: 58_000 }),
      persistSession: () => {
        noticesAtPersist.push(c.displayNotices?.length ?? 0);
      },
      postSessionSync: () => {
        noticesAtSync.push(c.displayNotices?.length ?? 0);
      },
    };

    expect(await runCompaction(deps, c.id, { auto: true })).toBe('compacted');
    expect(noticesAtPersist).toEqual([1]);
    expect(noticesAtSync).toEqual([1]);
    expect(c.displayNotices).toHaveLength(1);
    expect(c.displayNotices![0]!.messageIndex).toBe(c.messages.length);

    const reloaded = displayTranscriptRows(
      c.messages,
      [],
      c.compaction,
      [],
      c.displayNotices ?? [],
    );
    const reloadedNotices = reloaded.filter(
      (r) => r.role === 'system' && r.content.startsWith('Conversation compacted'),
    );
    expect(reloadedNotices).toHaveLength(1);

    const firstLive = mergeSyncedMessages([], reloaded);
    const afterNextSync = mergeSyncedMessages(firstLive, reloaded);
    const liveNotices = afterNextSync.filter(
      (m) => m.role === 'system' && m.content.startsWith('Conversation compacted'),
    );
    expect(liveNotices).toHaveLength(1);
  });

  it('does not log when the summary is rejected', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => '');
    const rows: CompactionLogEntry[] = [];
    const deps: CompactionDeps = { ...h.deps, logCompaction: (_t, entry) => rows.push(entry) };

    expect(await runCompaction(deps, c.id, { auto: true })).toBe('failed');
    expect(rows).toEqual([]);
  });

  it('compacts normally when nothing is listening for the log row', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));

    expect(await runCompaction(h.deps, c.id, { auto: true })).toBe('compacted');
  });

  it('emits finished(failed) when the summarization throws', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => {
      throw new Error('backend down');
    });
    const events: unknown[] = [];
    const deps: CompactionDeps = { ...h.deps, emitCompactionEvent: (event) => events.push(event) };

    expect(await runCompaction(deps, c.id, { auto: true, trigger: 'auto' })).toBe('failed');
    expect(events).toEqual([
      { conversationId: c.id, phase: 'started', trigger: 'auto' },
      { conversationId: c.id, phase: 'finished', outcome: 'failed', trigger: 'auto' },
    ]);
  });

  it('emits finished(failed) when persisting a usable summary throws', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));
    const events: unknown[] = [];
    const deps: CompactionDeps = {
      ...h.deps,
      persistSession: () => {
        throw new Error('storage unavailable');
      },
      emitCompactionEvent: (event) => events.push(event),
    };

    expect(await runCompaction(deps, c.id, { auto: true, trigger: 'auto' })).toBe('failed');
    expect(events).toEqual([
      { conversationId: c.id, phase: 'started', trigger: 'auto' },
      { conversationId: c.id, phase: 'finished', outcome: 'failed', trigger: 'auto' },
    ]);
    expect(h.released).toBe(true);
  });

  it('emits nothing when there is not enough history to compact', async () => {
    const c = conv([]);
    const h = harness(c, async () => long('summary'));
    const events: unknown[] = [];
    const deps: CompactionDeps = { ...h.deps, emitCompactionEvent: (event) => events.push(event) };

    expect(await runCompaction(deps, c.id, { auto: true, trigger: 'auto' })).toBe('skipped');
    expect(events).toEqual([]);
  });

  it('skips while a turn is streaming', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));
    const deps = { ...h.deps, isStreaming: () => true };

    expect(await runCompaction(deps, c.id, { auto: false })).toBe('skipped');
    expect(c.compaction).toBeUndefined();
  });

  it('re-compacting summarizes only what the previous summary did not cover', async () => {
    const c = conv([...base]);
    c.compaction = { summary: 'earlier summary', fromIndex: 2 };
    c.messages.push({ role: 'user', content: 'third task' });
    c.messages.push({ role: 'assistant', content: 'still working' });
    let prompt = '';
    const h = harness(c, async () => long('newer summary'));
    const deps: CompactionDeps = {
      ...h.deps,
      runPromptToMarkdown: async (text) => {
        prompt = text;
        return long('newer summary');
      },
    };

    await runCompaction(deps, c.id, { auto: true });

    expect(prompt).toContain('EARLIER SUMMARY:\nearlier summary');
    expect(prompt).toContain('second task');
    expect(prompt).not.toContain('third task');
    expect(c.compaction?.fromIndex).toBe(4);
  });

  it('records each successful compaction boundary and its auto or manual source', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));

    await runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' });
    const first = c.compaction!;
    c.messages.push(
      { role: 'user', content: 'third task' },
      { role: 'assistant', content: 'still working' },
    );
    await runCompaction(h.deps, c.id, { auto: false, trigger: 'sidebar' });

    expect(c.compaction?.dividers).toEqual([
      { generation: 1, fromIndex: first.fromIndex, source: 'auto' },
      { generation: 2, fromIndex: c.compaction?.fromIndex, source: 'manual' },
    ]);
  });

  it('after Clear Chat, a new compaction reads only the new conversation', async () => {
    const c = conv([...base]);
    c.compaction = { summary: 'stale secret summary', fromIndex: 20, generation: 1 };
    opClearMessages(c);
    c.messages = [...base];
    let prompt = '';
    const h = harness(c, async () => long('fresh summary'));
    h.deps.runPromptToMarkdown = async (text) => {
      prompt = text;
      return long('fresh summary');
    };

    await expect(runCompaction(h.deps, c.id, { auto: false })).resolves.toBe('compacted');
    expect(prompt).toContain('first task');
    expect(prompt).not.toContain('stale secret summary');
    expect(c.compaction?.generation).toBe(1);
  });

  it('shares one attempt across simultaneous admission, mid-turn and post-turn triggers', async () => {
    const c = conv([...base]);
    const h = harness(c, async () => long('summary'));
    let release!: (summary: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const runPrompt = vi.fn(() => pending);
    h.deps.runPromptToMarkdown = runPrompt;
    const admission = runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' });
    const midTurn = runCompaction(h.deps, c.id, { auto: true, trigger: 'auto', midTurn: true });
    const postTurn = runCompaction(h.deps, c.id, { auto: true, trigger: 'auto' });
    release(long('summary'));
    await expect(Promise.all([admission, midTurn, postTurn])).resolves.toEqual([
      'compacted',
      'compacted',
      'compacted',
    ]);
    expect(runPrompt).toHaveBeenCalledTimes(1);
  });

  it('records the agent’s last reply when the split could afford no tail', async () => {
    // The measured failure: a 21,860-char last exchange against a 4,000 cap, so
    // `selectCompactionSplit` retained nothing and the agent's closing words
    // reached the next turn only as the summarizer's paraphrase.
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
      // Tool results are costed at their 2,000-char excerpt size, so two of
      // these clear the 4,000-char tail budget the way a real investigation does.
      { role: 'tool', content: 'x'.repeat(5000) },
      { role: 'tool', content: 'y'.repeat(5000) },
      { role: 'assistant', content: 'Command is pasted — press Enter.' },
    ]);
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.fromIndex).toBe(c.messages.length);
    expect(c.compaction?.lastReply).toBe('Command is pasted — press Enter.');
  });

  it('does not duplicate words the retained tail already carries', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did the first task' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: 'Command is pasted — press Enter.' },
    ]);
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.fromIndex).toBeLessThan(c.messages.length);
    expect(c.compaction?.lastReply).toBeUndefined();
  });

  it('counts tool calls in the retained tail as running after the last reply', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'Done with the first task.' },
      { role: 'user', content: 'second task' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 't1', content: 'file text' },
    ]);
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.fromIndex).toBe(2);
    expect(c.compaction?.lastReply).toBe('Done with the first task.');
    expect(c.compaction?.lastReplyFollowedByTools).toBe(true);
  });
});

describe('compaction fit guard', () => {
  it('refuses a compaction that would not shrink a large window', async () => {
    // The returned summary is deliberately longer than this source. This
    // reaches the final fit guard after a split that does not rely on an
    // under-counted retained tail.
    const c = conv([
      { role: 'user', content: 'source request ' + 'u'.repeat(12_100) },
      { role: 'assistant', content: 'source work ' + 'a'.repeat(12_100) },
    ]);
    c.last_input_tokens = 200_000;
    const oversizedSummary =
      `Goal: summary\nState: recorded. ${'detail. '.repeat(3_500)}\nNext: continue.` +
      '\nFiles: none.\nConstraints: none recorded.\nErrors: none recorded.\nReference: none recorded.';
    const h = harness(c, async () => oversizedSummary);

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('failed');
    expect(c.compaction).toBeUndefined();
    expect(
      h.posted.some(
        (msg) =>
          msg.type === 'notice' && msg.message.includes('would not have reduced the context'),
      ),
    ).toBe(true);
  });

  it('compacts a large conversation that the summary plainly shrinks', async () => {
    // Regression: the pre-request floor check measures a candidate carrying an
    // EMPTY summary, and `applyCompactionWindow` treats a summary-less state as
    // "not compacted", handing back the whole transcript. The floor therefore
    // equalled the uncompacted size for every conversation, and the guard
    // refused every compaction over MIN_WINDOW_CHARS_FOR_FIT_GUARD with two
    // identical figures (~300,876 vs ~300,876 in the report that found it).
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push({ role: 'user', content: `task ${i} ` + 'a'.repeat(2000) });
      messages.push({ role: 'assistant', content: `done ${i} ` + 'b'.repeat(2000) });
    }
    messages.push({ role: 'user', content: 'last small task' });
    messages.push({ role: 'assistant', content: 'ok' });
    const c = conv(messages);
    c.last_input_tokens = 170_000;
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
    expect(c.compaction?.fromIndex).toBeLessThan(c.messages.length);
  });

  it('still compacts a small conversation, where no loop is possible', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'working' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: 'done' },
    ]);
    const h = harness(c, async () => long('summary'));

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('compacted');
  });

  it('counts tool-call arguments and attachments, which the old tail cost skipped', () => {
    const withArguments: ChatMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'a',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ content: 'y'.repeat(500) }) },
        },
      ],
    };
    expect(messageCostChars(withArguments)).toBeGreaterThan(500);

    const withAttachment: ChatMessage = {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/png;base64,${'z'.repeat(400)}` } },
      ],
    } as ChatMessage;
    expect(messageCostChars(withAttachment)).toBeGreaterThan(400);
  });
});

describe('compaction failure category mapping', () => {
  it.each<CompactionFailureCategory>([
    'incomplete-output',
    'budget-refusal',
    'invalid-summary',
    'model-error',
    'cancelled',
    'unknown',
  ])('preserves CompactionFailure category %s', (category) => {
    expect(compactionFailureCategory(new CompactionFailure(category, 'failure'))).toBe(category);
  });

  it.each(['AbortError', 'CancellationError'])('maps %s to cancelled', (name) => {
    const error = new Error('cancelled');
    error.name = name;
    expect(compactionFailureCategory(error)).toBe('cancelled');
  });

  it('maps a cancelled incomplete prompt to cancelled', () => {
    expect(compactionFailureCategory(new PromptIncompleteError('cancelled'))).toBe('cancelled');
  });

  it('maps a length-limited incomplete prompt to incomplete-output', () => {
    expect(compactionFailureCategory(new PromptIncompleteError('length'))).toBe(
      'incomplete-output',
    );
  });

  it.each([null, 'stop', 'content_filter'])(
    'maps incomplete finish reason %s to model-error',
    (reason) => {
      expect(compactionFailureCategory(new PromptIncompleteError(reason))).toBe('model-error');
    },
  );

  it('maps other errors to model-error', () => {
    expect(compactionFailureCategory(new Error('connection reset'))).toBe('model-error');
  });
});

describe('compaction failure retry policy', () => {
  it('retries no-finish output immediately and after 30 seconds without context growth', async () => {
    vi.useFakeTimers();
    try {
      const c = conv([
        { role: 'user', content: 'first task' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second task' },
        { role: 'assistant', content: 'working' },
      ]);
      c.last_input_tokens = 500;
      const attempts: CompactionAttemptLogEntry[] = [];
      let calls = 0;
      const h = harness(c, async () => {
        calls += 1;
        throw new PromptIncompleteError(null);
      });
      h.deps.logCompactionAttempt = (_conversation, entry) => attempts.push(entry);
      const options = { auto: true };

      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('failed');
      expect(attempts.find((entry) => entry.phase === 'finished')?.category).toBe('model-error');
      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('failed');
      expect(calls).toBe(2);
      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('skipped');
      expect(calls).toBe(2);

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('failed');
      expect(calls).toBe(3);
      expect(
        attempts.filter((entry) => entry.phase === 'finished').map((entry) => entry.category),
      ).toEqual(['model-error', 'model-error', 'model-error']);
      expect(attempts.find((entry) => entry.phase === 'suppressed')?.category).toBe('model-error');
      expect(c.last_input_tokens).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies a rejected counter as model-error without a floor retry', async () => {
    const c = conv([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second task' },
      { role: 'assistant', content: 'working' },
    ]);
    const h = harness(c, async () => long('summary'));
    const attempts: CompactionAttemptLogEntry[] = [];
    let counterCalls = 0;
    h.deps.logCompactionAttempt = (_conversation, entry) => attempts.push(entry);
    h.deps.tokenCountMode = () => 'count_tokens';
    h.deps.countTokens = async () => {
      counterCalls += 1;
      throw new Error('counter unavailable');
    };

    await expect(runCompaction(h.deps, c.id, { auto: true })).resolves.toBe('failed');
    expect(counterCalls).toBe(1);
    expect(h.promptOptions).toBeUndefined();
    expect(attempts.find((entry) => entry.phase === 'finished')?.category).toBe('model-error');
  });

  it('keeps length-limited output on the growth-only hold without a partial', async () => {
    vi.useFakeTimers();
    try {
      const c = conv([
        { role: 'user', content: 'first task' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second task' },
        { role: 'assistant', content: 'working' },
      ]);
      const attempts: CompactionAttemptLogEntry[] = [];
      let calls = 0;
      const h = harness(c, async () => {
        calls += 1;
        throw new PromptIncompleteError('length');
      });
      h.deps.logCompactionAttempt = (_conversation, entry) => attempts.push(entry);
      const options = { auto: true };

      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('failed');
      expect(attempts.find((entry) => entry.phase === 'finished')?.category).toBe(
        'incomplete-output',
      );
      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('skipped');
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(runCompaction(h.deps, c.id, options)).resolves.toBe('skipped');
      expect(attempts.find((entry) => entry.phase === 'suppressed')?.category).toBe(
        'incomplete-output',
      );
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('summary prompt continuation fidelity', () => {
  const base: ChatMessage[] = [
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: 'done' },
  ];

  it('asks for completed work and concluded investigation in State', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, base);
    expect(prompt).toContain('record what is already DONE');
    expect(prompt).toContain('naming the file, command or tool result');
  });

  it('keeps only one lesson for each fixed failure in Errors', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, base);
    expect(prompt).toContain('list blockers that are still unresolved');
    expect(prompt).toContain('for failures that were fixed, keep only the lesson');
    expect(prompt).toContain('with no history of fixed typos');
  });

  it('asks Next for the pending action or the unanswered question', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, base);
    expect(prompt).toContain('the question the user has not answered yet');
    expect(prompt).toContain('Do not list work the recorded outcomes already show finished');
  });

  it('supplies the agent’s plan, labelled as intent rather than evidence', () => {
    const prompt = buildSummaryPrompt('test local time', undefined, base, '', '', [
      { text: 'ship the fix', status: 'pending' },
      { text: 'write the test', status: 'done' },
    ]);
    expect(prompt).toContain('AGENT-MAINTAINED PLAN');
    expect(prompt).toContain('not a host record of what ran');
    expect(prompt).toContain('- [pending] ship the fix');
  });

  it('omits the plan block entirely when there is no plan', () => {
    expect(buildSummaryPrompt('test local time', undefined, base)).not.toContain(
      'AGENT-MAINTAINED PLAN',
    );
  });

  it('cuts the source to whole messages and says how many were dropped', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'the original request' },
      ...Array.from(
        { length: 20 },
        (_, i): ChatMessage => ({ role: 'tool', content: `middle ${i} ${'m'.repeat(3000)}` }),
      ),
      { role: 'assistant', content: 'FINAL: the build is green and the fix is committed.' },
    ];
    const prompt = buildSummaryPrompt('test local time', undefined, messages);

    // The most recent message survives intact — it is the completion report.
    expect(prompt).toContain('FINAL: the build is green and the fix is committed.');
    expect(prompt).toMatch(/\[\d+ tool results omitted for space/u);
    expect(prompt).toContain('read_tool_result');
  });
});

describe('compacted window resume guidance', () => {
  it('points at Next and discourages redoing recorded work, without a blanket trust', () => {
    const [replacementUser] = applyCompactionWindow([{ role: 'user', content: 'tail' }], {
      summary: 'Goal: x',
      fromIndex: 0,
    });
    const text = String(replacementUser?.content ?? '');

    expect(text).toContain('starting from what Next names');
    expect(text).toContain('do not redo an operation recorded as completed');
    expect(text).toContain('verify that one thing specifically');
    // No blanket "trust everything", and no ban on re-reading code.
    expect(text.toLowerCase()).not.toContain('trust everything');
  });
});
