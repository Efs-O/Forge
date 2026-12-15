import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// SESSIONS_DIR is computed at module load from os.homedir(), so the stub has to
// be in place before SessionLogger is imported.
/* eslint-disable @typescript-eslint/no-require-imports -- vi.hoisted() runs before this file's imports are initialized, so only require() is available inside it. */
const { fakeHome } = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const nodeOs = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  return {
    fakeHome: { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-decision-')) },
  };
});
/* eslint-enable @typescript-eslint/no-require-imports */
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});

import {
  runCompaction,
  runMidTurnCompaction,
  type CompactionDeps,
} from '../../src/sidebar/compaction/CompactionService';
import { formatCompactionResumeNote } from '../../src/sidebar/compaction/compactionTypes';
import { compactionPersistedSchema } from '../../src/sidebar/compaction/compactionPersistedSchema';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import { SessionLogger } from '../../src/sidebar/conversation/SessionLogger';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { HostToWebview } from '../../src/sidebar/messageBridge';

const DECISION = 224_378;
const USED_INPUT = 183_000;
const USED_OUTPUT = 648;
const USED = USED_INPUT + USED_OUTPUT; // 183,648
const MAX = 262_144;

const summary =
  `Goal: finish the request.\nState: recorded. ${'detail. '.repeat(50)}\n` +
  'Next: continue from the current request.\nFiles: src/a.ts.\n' +
  'Constraints: none.\nErrors: none.\nReference: none recorded.';

function conversation(): ConversationRuntime {
  return {
    id: 'c1',
    title: 'Decision size',
    createdAt: 1,
    updatedAt: 1,
    last_input_tokens: USED_INPUT,
    last_output_tokens: USED_OUTPUT,
    messages: [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'first response' },
      { role: 'user', content: 'current request' },
      { role: 'assistant', content: 'work in progress' },
    ],
  };
}

function harness(conv: ConversationRuntime): { deps: CompactionDeps; posted: HostToWebview[] } {
  const posted: HostToWebview[] = [];
  const deps: CompactionDeps = {
    post: (msg) => void posted.push(msg),
    getConversation: (id) => (id === conv.id ? conv : undefined),
    persistSession: () => undefined,
    postSessionSync: () => undefined,
    invalidateExactTokenBudget: () => undefined,
    postTokenBudget: () => undefined,
    isStreaming: () => false,
    beginCompaction: () => () => undefined,
    runPromptToMarkdown: async () => summary,
    currentLocalTime: () => 'test time',
    compactionMetrics: () => ({ max: MAX }),
  };
  return { deps, posted };
}

function noticeOf(conv: ConversationRuntime, posted: HostToWebview[]): string | undefined {
  expect(
    posted.some((m) => m.type === 'notice' && m.message.startsWith('Conversation compacted')),
  ).toBe(false);
  return conv.displayNotices?.find((n) => n.message.startsWith('Conversation compacted'))?.message;
}

// The fake home is this file's own temp folder; nothing else removes it.
afterAll(() => fs.rmSync(fakeHome.dir, { recursive: true, force: true }));

describe('compaction notice shows the decided size', () => {
  beforeEach(() => {
    fs.rmSync(path.join(fakeHome.dir, '.forge'), { recursive: true, force: true });
  });

  it('AC1: a mid-turn compaction posts the decided size with the trimmed figure', async () => {
    const conv = conversation();
    const { deps, posted } = harness(conv);
    const logRows: Array<{ decisionTokens?: number }> = [];
    deps.logCompaction = (_target, entry) => void logRows.push(entry);

    await expect(runMidTurnCompaction(deps, conv.id, DECISION)).resolves.toBe('compacted');

    // Same convention as the other notice tests: the host locale groups the
    // digits, the shape of the text is what is pinned.
    expect(noticeOf(conv, posted)).toBe(
      `Conversation compacted at ${DECISION.toLocaleString()} / ${MAX.toLocaleString()}` +
        ` (${USED.toLocaleString()} sent after trimming). Chat history is unchanged.`,
    );
    expect(conv.compaction?.resumeNote).toEqual({
      generation: 1,
      usedTokens: USED,
      maxTokens: MAX,
      decisionTokens: DECISION,
    });
    expect(logRows[0]).toMatchObject({ usedTokens: USED, decisionTokens: DECISION });
  });

  it.each([
    { label: 'decisionTokens is missing', options: { auto: true }, noteTokens: undefined },
    {
      label: 'decisionTokens is not greater than used',
      options: { auto: true, decisionTokens: USED },
      // Recorded on the note as a fact, but never shown: it changes nothing.
      noteTokens: USED,
    },
  ])('AC2: the notice is unchanged when $label', async ({ options, noteTokens }) => {
    const conv = conversation();
    const { deps, posted } = harness(conv);

    await expect(runCompaction(deps, conv.id, options)).resolves.toBe('compacted');

    expect(noticeOf(conv, posted)).toBe(
      `Conversation compacted at ${USED.toLocaleString()} / ${MAX.toLocaleString()}. Chat history is unchanged.`,
    );
    expect(conv.compaction?.resumeNote).toEqual({
      generation: 1,
      usedTokens: USED,
      maxTokens: MAX,
      ...(noteTokens !== undefined ? { decisionTokens: noteTokens } : {}),
    });
    expect(formatCompactionResumeNote(conv.compaction?.resumeNote)).toContain(
      `at ${USED.toLocaleString('en-US')} of ${MAX.toLocaleString('en-US')} tokens`,
    );
  });

  it('AC3: the resume note names both numbers when they differ', async () => {
    const conv = conversation();
    const { deps } = harness(conv);

    await expect(runMidTurnCompaction(deps, conv.id, DECISION)).resolves.toBe('compacted');

    expect(formatCompactionResumeNote(conv.compaction?.resumeNote)).toContain(
      'at 224,378 of 262,144 tokens of history (183,648 sent after trimming)',
    );
  });

  it('AC4: a persisted note round-trips with the field and parses without it', () => {
    const resumeNote = {
      generation: 1,
      usedTokens: USED,
      maxTokens: MAX,
      decisionTokens: DECISION,
    };
    const conversationState: ConversationRuntime = {
      id: 'persist',
      title: 'Persist',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      compaction: { summary: 'summary', fromIndex: 0, resumeNote },
    };
    const session = {
      activeConversationId: conversationState.id,
      conversations: [conversationState],
      history: [],
    };

    const persisted = runtimeToPersisted(session).conversations[0]!;
    expect(compactionPersistedSchema.parse(persisted.compaction).resumeNote).toEqual(resumeNote);
    expect(persistedToRuntime(persisted).compaction?.resumeNote).toEqual(resumeNote);
    // A note saved before the field existed still parses, with the field absent.
    expect(
      compactionPersistedSchema.parse({
        summary: 'legacy',
        fromIndex: 0,
        resumeNote: { generation: 1, usedTokens: 1_000 },
      }).resumeNote,
    ).toEqual({ generation: 1, usedTokens: 1_000 });
  });

  it('AC5: the compaction session-log row carries decision_tokens', () => {
    const logger = new SessionLogger('decision-size', 'Decision', 'm1');
    const base = {
      generation: 1,
      fromIndex: 2,
      usedTokens: USED,
      maxTokens: MAX,
      summaryChars: 10,
      summary: 'summary',
      trigger: 'auto',
    };
    logger.logCompaction({ ...base, decisionTokens: DECISION }, 'm1');
    logger.logCompaction(base, 'm1');

    const rows = fs
      .readFileSync(path.join(fakeHome.dir, '.forge', 'sessions', 'decision-size.jsonl'), 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row['type'] === 'compaction');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ decision_tokens: DECISION, used_tokens: USED });
    expect(rows[1]).not.toHaveProperty('decision_tokens');
  });
});
