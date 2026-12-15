/**
 * Prompt-prefix stability.
 *
 * llama-server reuses the longest common prefix between the incoming prompt
 * and the one its slot last held, and re-evaluates everything after the first
 * divergent token. Measured on b10430: an append-only turn re-evaluated 21
 * tokens in 618 ms, while changing ONE LINE near the head of the same 4.9K
 * prompt re-evaluated 4971 tokens in 7605 ms.
 *
 * So these tests assert on WHERE the model-facing copy diverges, not just on
 * what it contains. A change that keeps every assertion in
 * `test/unit/PlanTools.test.ts` green can still move a volatile field back to
 * the head and cost 12x on every turn, invisibly.
 *
 * See docs/plans/PROMPT_PREFIX_STABILITY_PLAN.md.
 */

import { describe, expect, it } from 'vitest';
import {
  injectTurnContext,
  freezeTurnContext,
  freezeTurnContextAndConsumeResumeNote,
  isNewChatFirstTurn,
} from '../../src/sidebar/turn/turnContext';
import {
  expandOrphanPlanMarkers,
  shouldUsePlanUnchangedNote,
} from '../../src/sidebar/turn/turnContextPlanDedup';
import {
  slimPersistMessages,
  chatMessagesFromSlim,
} from '../../src/sidebar/conversation/sessionTypes';
import { PLAN_GUIDANCE, PLAN_UNCHANGED_NOTE, renderPlan } from '../../src/tools/planTools';
import { renderMemoryIndexBlock } from '../../src/tools/memoryTools';
import { annotateRereads } from '../../src/agent/staleReadSupersede';
import { nudgeTruncatedResults } from '../../src/agent/truncatedResultNudge';
import { stampToolResultClocks } from '../../src/agent/toolResultClock';
import { prepareToolResultContext } from '../../src/agent/toolResultContext';
import {
  applyCompactionWindow,
  compactionWindowStart,
} from '../../src/sidebar/compaction/compactionWindow';
import { ageOutImageParts } from '../../src/sidebar/imageParts';
import { injectSystemPrompt } from '../../src/llm/SystemPromptInjector';
import type { ChatMessage } from '../../src/llm/types';
import type { ModelConfig, LlamaServerConfig } from '../../src/config/types';
import type { ConversationPlan, PlanItem } from '../../src/sidebar/conversation/sessionTypes';

const ITEMS: PlanItem[] = [
  { text: 'inspect BackendPool', status: 'done' },
  { text: 'fix lease release', status: 'active' },
  { text: 'add regression tests', status: 'pending' },
];
const PLAN: ConversationPlan = { items: ITEMS, updatedAt: 1_000 };
const FINISHED_PLAN: ConversationPlan = {
  items: ITEMS.map((item) => ({ ...item, status: 'done' as const })),
  updatedAt: 2_000,
};

const SYSTEM = 'Forge rules. Workspace root: /repo';

function conversation(): ChatMessage[] {
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: 'first request' },
    { role: 'assistant', content: null, tool_calls: [] },
    { role: 'tool', content: 'read_file result', tool_call_id: 'a' },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: 'second request' },
  ];
}

/** Index of the first message that differs, or -1 when the two are identical. */
function firstDivergence(a: ChatMessage[], b: ChatMessage[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return i;
  }
  return -1;
}

describe('A - normal turn extension', () => {
  it('leaves every earlier message byte-identical and adds only at the tail', () => {
    const before = injectTurnContext(conversation(), { activeFile: '/repo/a.ts', plan: PLAN });
    const grown = injectTurnContext(
      [
        ...conversation(),
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'third request' },
      ],
      { activeFile: '/repo/a.ts', plan: PLAN },
    );

    // The turn-context block moves with the latest user message, so the old
    // one loses it — everything before that point must be untouched.
    expect(grown.slice(0, 5)).toEqual(before.slice(0, 5));
    expect(grown).toHaveLength(before.length + 2);
  });
});

describe('B - active file change', () => {
  it('does not touch the system message or any history', () => {
    const a = injectTurnContext(conversation(), { activeFile: '/repo/a.ts', plan: PLAN });
    const b = injectTurnContext(conversation(), { activeFile: '/repo/b.ts', plan: PLAN });

    expect(a[0]).toEqual({ role: 'system', content: SYSTEM });
    expect(b[0]).toEqual({ role: 'system', content: SYSTEM });
    // This is the whole point: divergence at the LAST message, not the first.
    expect(firstDivergence(a, b)).toBe(a.length - 1);
  });

  it('never renders the active file into the system prompt', () => {
    const out = injectTurnContext(conversation(), { activeFile: '/repo/secret.ts' });
    expect(out[0]?.content).not.toContain('secret.ts');
    expect(String(out[out.length - 1]?.content)).toContain('/repo/secret.ts');
  });
});

describe('C - plan unchanged, clock advanced', () => {
  it('produces a byte-identical prompt', () => {
    const stale: ConversationPlan = { items: ITEMS, updatedAt: 0 };
    const fresh: ConversationPlan = { items: ITEMS, updatedAt: 9_999_999 };
    expect(injectTurnContext(conversation(), { plan: stale })).toEqual(
      injectTurnContext(conversation(), { plan: fresh }),
    );
  });

  it('keeps updatedAt out of the model-facing text entirely', () => {
    const out = injectTurnContext(conversation(), { plan: PLAN });
    expect(JSON.stringify(out)).not.toContain('1000');
    expect(JSON.stringify(out)).not.toMatch(/ago|just now/);
  });
});

// Measured on Strata, 2026-10: with the date in the system prompt, midnight
// changed the head of the prefix and re-read chats 140-176 messages long.
describe('C2 - date rolls over between turns', () => {
  it('leaves the system message and every earlier message byte-identical', () => {
    const history = conversation().slice(0, 5);
    freezeTurnContext(history, { currentDate: '2026-10-19' });
    const yesterday = injectTurnContext(history, {});
    const today = [
      ...history.map((message) => ({ ...message })),
      { role: 'user', content: 'second request' },
    ] satisfies ChatMessage[];
    freezeTurnContext(today, { currentDate: '2026-10-20' });
    const prepared = injectTurnContext(today, {});

    expect(prepared[0]).toEqual({ role: 'system', content: SYSTEM });
    expect(prepared.slice(0, yesterday.length)).toEqual(yesterday);
    expect(String(yesterday[1]?.content)).toContain("Today's date: 2026-10-19");
    expect(String(prepared.at(-1)?.content)).toContain("Today's date: 2026-10-20");
  });

  it('renders no date line when the state carries none', () => {
    const out = injectTurnContext(conversation(), { activeFile: '/repo/a.ts' });
    expect(JSON.stringify(out)).not.toContain("Today's date");
  });
});

describe('D - plan changed', () => {
  it('diverges at the latest user message, not the first', () => {
    const before = injectTurnContext(conversation(), { plan: PLAN });
    const after = injectTurnContext(conversation(), {
      plan: { items: [...ITEMS, { text: 'ship it', status: 'pending' }], updatedAt: 2_000 },
    });

    expect(firstDivergence(before, after)).toBe(before.length - 1);
    // The first user message is history. It must not carry the plan any more.
    expect(String(before[1]?.content)).toBe('first request');
  });
});

describe('mid-turn tell', () => {
  it('leaves the turn-opening request untouched and appends only at the tail', () => {
    const round = [
      ...conversation(),
      { role: 'assistant', content: null, tool_calls: [] },
      { role: 'tool', content: 'search result', tool_call_id: 'b' },
    ] satisfies ChatMessage[];
    const before = injectTurnContext(round, { activeFile: '/repo/a.ts', plan: PLAN });
    const withTell = injectTurnContext(
      [...round, { role: 'user', content: 'also update CHANGES.md', midTurn: true }],
      { activeFile: '/repo/a.ts', plan: PLAN },
    );

    expect(firstDivergence(before, withTell)).toBe(before.length);
    expect(withTell.at(-1)).toEqual({
      role: 'user',
      content: 'also update CHANGES.md',
      midTurn: true,
    });
  });
});

describe('E/F/G/H - documented invalidation cases', () => {
  it('E: a changed system prompt legitimately changes the prefix', () => {
    const a = injectTurnContext(conversation(), { plan: PLAN });
    const withNewInstructions = conversation();
    withNewInstructions[0] = { role: 'system', content: `${SYSTEM}\nProject: be terse` };
    const b = injectTurnContext(withNewInstructions, { plan: PLAN });
    expect(firstDivergence(a, b)).toBe(0);
  });

  it('H: compaction legitimately rewrites the window', () => {
    const compacted = applyCompactionWindow(conversation(), {
      summary: 'we fixed the pool',
      fromIndex: 4,
    });
    expect(compacted[0]?.role).toBe('user');
    expect(String(compacted[1]?.content)).toContain('we fixed the pool');
  });
});

describe('strict chat-template safety', () => {
  it('never creates two consecutive user turns', () => {
    const out = injectTurnContext(conversation(), { activeFile: '/repo/a.ts', plan: PLAN });
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i]?.role === 'user' && out[i - 1]?.role === 'user').toBe(false);
    }
  });

  it('never lands between an assistant tool_calls turn and its tool result', () => {
    // A user message there is exactly the shape gemma-family templates reject.
    const out = injectTurnContext(conversation(), { plan: PLAN });
    const roles = out.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  });

  it('folds into a compaction preamble rather than inserting beside it', () => {
    // After a compaction the only user message may be the preamble itself.
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'Compacted replacement context.' },
      { role: 'assistant', content: 'Goal: ship it.' },
    ];
    const out = injectTurnContext(messages, { plan: PLAN });
    expect(out.map((m) => m.role)).toEqual(['system', 'user', 'assistant']);
    expect(String(out[1]?.content)).toContain('Compacted replacement context.');
  });

  it('stands alone only when there is no user message to fold into', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'assistant', content: 'resuming' },
    ];
    const out = injectTurnContext(messages, { plan: PLAN });
    expect(out.map((m) => m.role)).toEqual(['system', 'user', 'assistant']);
    expect(out[1]?.internal).toBe(true);
  });

  it('preserves multimodal content parts on an attachment-bearing prompt', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this screenshot.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
    ];
    const out = injectTurnContext(messages, { activeFile: '/repo/a.ts' });
    const content = out[1]?.content;
    expect(Array.isArray(content)).toBe(true);
    expect(Array.isArray(content) && content[0]).toEqual(
      expect.objectContaining({ type: 'text', text: expect.stringContaining('/repo/a.ts') }),
    );
    expect(Array.isArray(content) && content[2]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,abc' },
    });
  });

  describe('context-trim prefix stability', () => {
    it('keeps earlier prepared messages byte-identical between watermark advances', () => {
      const model: ModelConfig = {
        name: 'trim-test',
        num_ctx: 131_072,
        n_parallel: 1,
      } as ModelConfig;
      const state = { reasoningDropped: 0, excerpts: new Map<string, number>() };
      const messages: ChatMessage[] = [
        { role: 'user', content: 'u'.repeat(10_000) },
        ...Array.from({ length: 10 }, (_, index) => ({
          role: 'tool' as const,
          tool_call_id: `large-result-${index}`,
          content: 'x'.repeat(50_000),
        })),
      ];
      let previous: ChatMessage[] | undefined;
      let advances = 0;

      for (let round = 0; round < 20; round += 1) {
        messages.push(
          {
            role: 'assistant',
            content: null,
            reasoning_content: `reasoning-${round}-${'r'.repeat(1_000)}`,
            tool_calls: [
              {
                id: `call-${round}`,
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: `call-${round}`, content: 't'.repeat(9_300) },
        );
        const result = prepareToolResultContext({
          messages,
          toolTokens: 0,
          model,
          responseReserve: 10_000,
          state,
        });
        if (round === 0) {
          expect(result.messages[1]?.content).not.toBe(messages[1]?.content);
        }
        if (result.trimAdvanced) advances += 1;
        if (previous && !result.trimAdvanced) {
          expect(
            JSON.stringify(result.messages.slice(0, previous.length)) === JSON.stringify(previous),
          ).toBe(true);
        }
        previous = result.messages;
      }

      expect(advances).toBeLessThanOrEqual(3);
    });
  });
});

describe('a turn held across tool rounds', () => {
  // The block folds into the last USER message, which on round N of a tool loop
  // is the request that OPENED the turn -- close to the head. So the state must
  // be snapshotted at turn start; rebuilding it from live state each round
  // rewrites the prompt near the head and invalidates the turn's own rounds.
  // Measured before the fix: reuse 76% -> 39%, 15401 tokens re-evaluated on a
  // round that grew the prompt by 186.
  const round = (n: number): ChatMessage[] => {
    const out = conversation();
    for (let i = 0; i < n; i += 1) {
      out.push({ role: 'assistant', content: null, tool_calls: [] });
      out.push({ role: 'tool', content: `result ${i}`, tool_call_id: `t${i}` });
    }
    return out;
  };

  it('keeps every round byte-identical up to the new tool turns', () => {
    const state = { activeFile: '/repo/a.ts', plan: PLAN };
    const r1 = injectTurnContext(round(1), state);
    const r3 = injectTurnContext(round(3), state);
    // r1 is a strict prefix of r3: the rounds only appended.
    expect(r3.slice(0, r1.length)).toEqual(r1);
  });

  it('diverges near the HEAD when the plan is re-read mid-turn (no frozen block)', () => {
    // This is the failure the snapshot prevents, asserted so a regression is
    // visible as a divergence index rather than as a slow agent.
    // Without a frozen block, the live state is folded in, so a plan change
    // rewrites the prompt near the head.
    const before = injectTurnContext(round(3), { plan: PLAN });
    const after = injectTurnContext(round(3), {
      plan: { items: [...ITEMS, { text: 'and this', status: 'pending' }], updatedAt: 2_000 },
    });
    const idx = firstDivergence(before, after);
    // Divergence lands on the turn's opening request -- the last user message,
    // with this turn's tool rounds appended after it.
    expect(idx).toBe(before.map((m) => m.role).lastIndexOf('user'));
    // And everything from there to the tail is this turn's rounds, all of which
    // the server would have to re-evaluate. That is the cost being avoided.
    expect(before.length - idx).toBeGreaterThan(6);
  });

  it('diverges nowhere when the plan changes but the message has a frozen block', () => {
    // With a frozen block, the frozen text is used and the live state is
    // ignored for that message. A plan change does not rewrite the prompt.
    const msgs = round(3);
    freezeTurnContext(msgs, { plan: PLAN });
    const before = injectTurnContext(msgs, { plan: PLAN });
    const after = injectTurnContext(msgs, {
      plan: { items: [...ITEMS, { text: 'and this', status: 'pending' }], updatedAt: 2_000 },
    });
    expect(firstDivergence(before, after)).toBe(-1);
  });
});

describe('the stored transcript', () => {
  it('is never mutated — only the model-facing copy changes', () => {
    const stored = conversation();
    const snapshot = JSON.stringify(stored);
    injectTurnContext(stored, { activeFile: '/repo/a.ts', plan: PLAN });
    expect(JSON.stringify(stored)).toBe(snapshot);
  });

  it('adds nothing at all when there is no volatile state', () => {
    const messages = conversation();
    expect(injectTurnContext(messages, {})).toBe(messages);
    expect(injectTurnContext(messages, { plan: { items: [], updatedAt: 0 } })).toBe(messages);
  });

  it('emits one block per frozen message plus at most one live block', () => {
    // No frozen messages: exactly one live block.
    const once = injectTurnContext(conversation(), { activeFile: '/a.ts', plan: PLAN });
    const twice = injectTurnContext(conversation(), { activeFile: '/a.ts', plan: PLAN });
    expect(twice).toEqual(once);
    const blocks =
      JSON.stringify(once).split('[Forge turn context, as of this message]').length - 1;
    expect(blocks).toBe(1);

    // With a frozen message: one frozen block + one live block.
    const msgs = conversation();
    freezeTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    const withFrozen = injectTurnContext(msgs, { activeFile: '/b.ts', plan: PLAN });
    const frozenBlocks =
      JSON.stringify(withFrozen).split('[Forge turn context, as of this message]').length - 1;
    expect(frozenBlocks).toBe(2);
  });

  it('carries both the active file and the plan in one block', () => {
    const tail = String(
      injectTurnContext(conversation(), { activeFile: '/repo/a.ts', plan: PLAN }).at(-1)?.content,
    );
    expect(tail).toContain('Active file: /repo/a.ts');
    expect(tail).toContain(renderPlan(ITEMS));
    expect(tail).toContain('second request');
  });

  // The guidance moved out of FORGE.md (and so out of the system prompt) to
  // ride with the plan. Two things must hold: it arrives WITH a plan, and it
  // costs nothing at all when there is none.
  it('delivers the plan guidance with the plan, and not without one', () => {
    const withPlan = String(
      injectTurnContext(conversation(), { activeFile: '/repo/a.ts', plan: PLAN }).at(-1)?.content,
    );
    expect(withPlan).toContain(PLAN_GUIDANCE);

    const noPlan = JSON.stringify(injectTurnContext(conversation(), { activeFile: '/repo/a.ts' }));
    expect(noPlan).not.toContain('authoritative specification');
  });

  // It rides in the tail block, never the system message: content that appears
  // at the head when update_plan first fires invalidates the whole KV cache.
  it('keeps the guidance out of the system prompt', () => {
    const messages = injectTurnContext(conversation(), { plan: PLAN });
    const system = messages.filter((message) => message.role === 'system');
    expect(JSON.stringify(system)).not.toContain('authoritative specification');
  });
});

// ---------------------------------------------------------------------------
// Fix A: annotateRereads — prefix property test (PREFIX_REWRITES_PLAN.md §8)
// ---------------------------------------------------------------------------

describe('Fix A: annotateRereads prefix property', () => {
  /**
   * Runs the model-facing chain from `applyCompactionWindow` through
   * `stampToolResultClocks` (image aging included, `prepareToolResultContext`
   * with room to spare) and returns the model-facing messages.
   */
  function runChain(
    messages: ChatMessage[],
    compaction?: { summary: string; fromIndex: number },
  ): ChatMessage[] {
    const expanded = expandOrphanPlanMarkers(messages, compactionWindowStart(compaction));
    const windowed = applyCompactionWindow(expanded, compaction);
    const visible = ageOutImageParts(windowed, undefined);
    const injected = injectSystemPrompt(visible, {
      render: () => 'Forge rules. Workspace root: /repo',
    } as never);
    const withTurnContext = injectTurnContext(injected, { activeFile: '/repo/a.ts' });
    const annotated = annotateRereads(withTurnContext);
    const nudged = nudgeTruncatedResults(annotated);
    const stamped = stampToolResultClocks(nudged);
    const prepared = prepareToolResultContext({
      messages: stamped,
      toolTokens: 0,
      model: { name: 'test', num_ctx: 128_000 } as ModelConfig,
      server: { default_num_ctx: 128_000 } as LlamaServerConfig,
    });
    return prepared.messages;
  }

  it('output(messages[0..k]) is a byte prefix of output(messages[0..k+n]) when the extension re-reads an early file', () => {
    // Build a base conversation: user asks, assistant reads a file, gets result.
    const base: ChatMessage[] = [
      { role: 'user', content: 'Fix the bug in app.ts.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'r1',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'r1',
        name: 'read_file',
        content: 'export const version = 1;',
        stampedAt: 1000,
      },
      { role: 'assistant', content: 'I see the bug.' },
    ];

    // The extension re-reads the same file later in the turn.
    const extended: ChatMessage[] = [
      ...base,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'r2',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'r2',
        name: 'read_file',
        content: 'export const version = 2;',
        stampedAt: 2000,
      },
      { role: 'assistant', content: 'Fixed.' },
    ];

    const short = runChain(base);
    const long = runChain(extended);

    // The first output must be a byte prefix of the second.
    const divergence = firstDivergence(short, long);
    expect(divergence === -1 || divergence >= short.length).toBe(true);
  });

  it('freezes a full plan once and uses the marker for unchanged turns', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'first answer' },
    ];
    freezeTurnContextAndConsumeResumeNote(messages, { plan: PLAN }, undefined);
    messages.push({ role: 'user', content: 'second request' });
    freezeTurnContextAndConsumeResumeNote(messages, { plan: PLAN }, undefined);
    messages.push({ role: 'assistant', content: 'second answer' });
    messages.push({ role: 'user', content: 'third request' });
    freezeTurnContextAndConsumeResumeNote(messages, { plan: PLAN }, undefined);

    expect(messages[0]?.turnContext).toContain(renderPlan(ITEMS));
    expect(messages[2]?.turnContext).toContain(PLAN_UNCHANGED_NOTE);
    expect(messages[2]?.turnContext).not.toContain(PLAN_GUIDANCE);
    expect(messages[4]?.turnContext).toContain(PLAN_UNCHANGED_NOTE);
    expect(messages[4]?.turnContext).not.toContain(PLAN_GUIDANCE);

    const changed: ChatMessage[] = [
      ...messages.slice(0, 4),
      { role: 'user', content: 'third request' },
    ];
    const changedPlan = {
      items: [...ITEMS, { text: 'ship the fix', status: 'pending' as const }],
      updatedAt: 2_000,
    };
    freezeTurnContextAndConsumeResumeNote(changed, { plan: changedPlan }, undefined);
    expect(changed[4]?.turnContext).toContain(renderPlan(changedPlan.items));
    expect(changed[4]?.turnContext).not.toContain(PLAN_UNCHANGED_NOTE);
  });

  it('keeps prepared prefixes byte-identical when the next turn adds an unchanged plan marker', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'first answer' },
    ];
    freezeTurnContextAndConsumeResumeNote(messages, { plan: PLAN }, undefined);
    const first = runChain(messages);
    expect(runChain(messages)).toEqual(first);

    messages.push({ role: 'user', content: 'second request' });
    freezeTurnContextAndConsumeResumeNote(messages, { plan: PLAN }, undefined);
    expect(runChain(messages).slice(0, first.length)).toEqual(first);
  });

  it('expands only the first visible orphan marker from the frozen full copy', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: 'first',
        turnContext: `before\n${renderPlan(ITEMS)}\n\n${PLAN_GUIDANCE}`,
      },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'second', turnContext: `before\n${PLAN_UNCHANGED_NOTE}` },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'third', turnContext: `before\n${PLAN_UNCHANGED_NOTE}` },
    ];
    const before = JSON.stringify(messages);
    const compaction = { summary: 'summary', fromIndex: 2, generation: 1 };
    const expanded = expandOrphanPlanMarkers(messages, compactionWindowStart(compaction));
    const prepared = runChain(messages, compaction);
    const repeated = runChain(messages, compaction);

    expect(expanded).not.toBe(messages);
    expect(expanded[2]?.turnContext).toBe(`before\n${renderPlan(ITEMS)}\n\n${PLAN_GUIDANCE}`);
    expect(expanded[4]?.turnContext).toContain(PLAN_UNCHANGED_NOTE);
    expect(prepared.map((message) => String(message.content)).join('\n')).toContain(
      renderPlan(ITEMS),
    );
    expect(
      prepared
        .map((message) => String(message.content))
        .join('\n')
        .match(/Task plan: unchanged/g),
    ).toHaveLength(1);
    expect(prepared).toEqual(repeated);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it('freezes a full plan when compaction hides every earlier full copy', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: 'first',
        turnContext: `old\n${renderPlan(ITEMS)}\n\n${PLAN_GUIDANCE}`,
      },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'second', turnContext: `old\n${PLAN_UNCHANGED_NOTE}` },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'third request' },
    ];

    freezeTurnContextAndConsumeResumeNote(
      messages,
      { plan: PLAN },
      { summary: 'summary', fromIndex: 2, generation: 1 },
    );

    expect(messages[4]?.turnContext).toContain(renderPlan(ITEMS));
    expect(messages[4]?.turnContext).toContain(PLAN_GUIDANCE);
    expect(messages[4]?.turnContext).not.toContain(PLAN_UNCHANGED_NOTE);
  });

  it('recognizes and expands an older full plan section after its guidance changes', () => {
    const oldGuidance = 'Older build guidance that differs from the current version.';
    const oldFullCopy = `before\n${renderPlan(ITEMS)}\n\n${oldGuidance}\n[/Forge turn context]`;
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first', turnContext: oldFullCopy },
      { role: 'assistant', content: 'one' },
      {
        role: 'user',
        content: 'second',
        turnContext: `before\n${PLAN_UNCHANGED_NOTE}\n[/Forge turn context]`,
      },
    ];

    expect(shouldUsePlanUnchangedNote(messages, PLAN, 0)).toBe(false);
    const expanded = expandOrphanPlanMarkers(messages, 2);

    expect(expanded[2]?.turnContext).toBe(
      `before\n${renderPlan(ITEMS)}\n\n${oldGuidance}\n[/Forge turn context]`,
    );
  });

  it('the earlier read_file result is byte-identical before and after the re-read', () => {
    const base: ChatMessage[] = [
      { role: 'user', content: 'Read the file.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'r1',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'r1',
        name: 'read_file',
        content: 'export const version = 1;',
        stampedAt: 1000,
      },
    ];

    const extended: ChatMessage[] = [
      ...base,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'r2',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'r2',
        name: 'read_file',
        content: 'export const version = 2;',
        stampedAt: 2000,
      },
    ];

    const short = runChain(base);
    const long = runChain(extended);

    // The earlier result is the same bytes in both outputs.
    const earlier = (out: ChatMessage[]) => out.find((m) => m.tool_call_id === 'r1');
    expect(earlier(short)).toBeDefined();
    expect(JSON.stringify(earlier(long))).toBe(JSON.stringify(earlier(short)));

    // Only the later result carries the note.
    const later = long.find((m) => m.tool_call_id === 'r2');
    expect(later?.content).toContain('[Forge: this replaces your earlier read of src/app.ts.');
    expect(earlier(long)?.content).not.toContain('[Forge:');
  });
});

describe('freezeTurnContext', () => {
  it('omits a finished plan and leaves no empty frozen block', () => {
    const withOtherState: ChatMessage[] = [{ role: 'user', content: 'finished task' }];
    expect(
      freezeTurnContext(withOtherState, { activeFile: '/repo/a.ts', plan: FINISHED_PLAN }),
    ).toBe(true);
    const block = withOtherState[0]?.turnContext;
    expect(block).toContain('Active file: /repo/a.ts');
    expect(block).not.toContain('Task plan (recorded by Forge)');
    expect(block).not.toContain(PLAN_GUIDANCE);
    expect(block).not.toContain(PLAN_UNCHANGED_NOTE);

    const onlyFinishedPlan: ChatMessage[] = [{ role: 'user', content: 'finished task' }];
    expect(freezeTurnContext(onlyFinishedPlan, { plan: FINISHED_PLAN })).toBe(false);
    expect(onlyFinishedPlan[0]?.turnContext).toBeUndefined();
  });

  it('starts a new full plan after a finished plan turn', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'finish the old task' }];
    expect(freezeTurnContext(messages, { plan: FINISHED_PLAN })).toBe(false);
    messages.push(
      { role: 'assistant', content: 'The old task is complete.' },
      { role: 'user', content: 'start new work' },
    );
    const newItems: PlanItem[] = [{ text: 'begin the new task', status: 'active' }];

    expect(freezeTurnContext(messages, { plan: { items: newItems, updatedAt: 3_000 } })).toBe(true);
    expect(messages[2]?.turnContext).toContain(renderPlan(newItems));
    expect(messages[2]?.turnContext).toContain(PLAN_GUIDANCE);
    expect(messages[2]?.turnContext).not.toContain(PLAN_UNCHANGED_NOTE);
  });

  it('is idempotent: a second freeze leaves the block unchanged', () => {
    const msgs = conversation();
    freezeTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    // freezeTurnContext targets the LAST non-midTurn user message.
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !m.midTurn)!;
    expect(lastUser.turnContext).toBeDefined();
    const snapshot = lastUser.turnContext!;

    // A retry with a different state must not overwrite the frozen block.
    freezeTurnContext(msgs, { activeFile: '/b.ts', plan: { items: [], updatedAt: 9999 } });
    expect(lastUser.turnContext).toBe(snapshot);
  });

  it('keeps frozen blocks when the live state renders empty', () => {
    const msgs = conversation();
    freezeTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    // No active file and no plan now: nothing live to add, but the frozen
    // block is history and must still reach the model byte-for-byte.
    const withLive = injectTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    const empty = injectTurnContext(msgs, {});
    expect(firstDivergence(withLive, empty)).toBe(-1);
    expect(String(empty.at(-1)?.content)).toContain('Active file: /a.ts');
  });

  it('does not freeze midTurn messages', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'original request' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'mid-turn tell', midTurn: true },
    ];
    freezeTurnContext(msgs, { activeFile: '/a.ts' });
    expect(msgs[0]?.turnContext).toBeDefined();
    expect(msgs[2]?.turnContext).toBeUndefined();
  });

  it('does nothing when there is no user message', () => {
    const msgs: ChatMessage[] = [{ role: 'assistant', content: 'hello' }];
    freezeTurnContext(msgs, { activeFile: '/a.ts' });
    expect(msgs[0]?.turnContext).toBeUndefined();
  });
});

describe('injectTurnContext with frozen blocks', () => {
  it('does not add a finished plan through the live fallback', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'continue after finishing' }];

    const injected = injectTurnContext(messages, { plan: FINISHED_PLAN });

    expect(injected).toEqual(messages);
    expect(JSON.stringify(injected)).not.toContain(renderPlan(FINISHED_PLAN.items));
    expect(JSON.stringify(injected)).not.toContain(PLAN_GUIDANCE);
  });

  it('folds frozen blocks in place and does not move them', () => {
    const msgs = conversation();
    freezeTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    // freezeTurnContext targets the LAST non-midTurn user message.
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !m.midTurn)!;
    const frozen = lastUser.turnContext!;

    const out = injectTurnContext(msgs, { activeFile: '/b.ts', plan: PLAN });
    // The frozen block is folded into the same message, not moved.
    const target = [...out].reverse().find((m) => m.role === 'user' && !m.midTurn)!;
    expect(target.content).toContain(frozen);
    // The live block is NOT folded into the same message (it already has a frozen one).
    // Step 2 should not fire because the message has turnContext.
    expect(target.content).not.toContain(
      '[Forge turn context, as of this message]\n\n[Forge turn context, as of this message]',
    );
  });

  it('pre-change conversations (no turnContext anywhere) behave exactly as today', () => {
    const msgs = conversation();
    // No freezeTurnContext call — simulates a conversation from before this change.
    const out = injectTurnContext(msgs, { activeFile: '/a.ts', plan: PLAN });
    const blocks = JSON.stringify(out).split('[Forge turn context, as of this message]').length - 1;
    expect(blocks).toBe(1);
  });

  it('standalone fallback when no user message exists', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: 'hello' },
    ];
    const out = injectTurnContext(msgs, { activeFile: '/a.ts' });
    // A standalone user message should appear after the system message.
    expect(out[1]?.role).toBe('user');
    expect(out[1]?.content).toContain('[Forge turn context, as of this message]');
  });
});

describe('first-turn workspace memory index', () => {
  it('freezes the exact index on a new chat first turn and omits it on later turns', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    const firstIndex = ['- older: first note', '- newest: second note'];
    expect(isNewChatFirstTurn(messages, undefined)).toBe(true);
    freezeTurnContext(messages, { memoryIndex: firstIndex });
    const first = injectTurnContext(messages, { memoryIndex: firstIndex });
    const firstContent = first[0]?.content;
    expect(firstContent).toBe(
      '[Forge turn context, as of this message]\n' +
        'Stored memories in this workspace (saved with `remember`; call `recall` with a key for its full value):\n' +
        '- newest: second note\n' +
        '- older: first note\n' +
        '[/Forge turn context]\n\nhello',
    );

    messages.push({ role: 'assistant', content: 'ack' }, { role: 'user', content: 'next' });
    const updatedIndex = [...firstIndex, '- saved-later: added between turns'];
    expect(isNewChatFirstTurn(messages, undefined)).toBe(false);
    freezeTurnContext(messages, {});
    const later = injectTurnContext(messages, {});
    expect(later[0]?.content).toBe(firstContent);
    expect(later[2]?.content).toBe('next');
    expect(JSON.stringify(later)).not.toContain(updatedIndex[2]);
  });

  it('adds no block for an empty index or a chat resumed from compaction', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    expect(renderMemoryIndexBlock([])).toBeUndefined();
    expect(injectTurnContext(messages, { memoryIndex: [] })).toBe(messages);
    expect(isNewChatFirstTurn(messages, { summary: 'prior work', fromIndex: 0 })).toBe(false);
  });

  it('shows only the newest 24 lines by default and reports the omitted count', () => {
    const lines = Array.from({ length: 61 }, (_, i) => `- k${i + 1}: d${i + 1}`);
    const rendered = renderMemoryIndexBlock(lines);
    expect(rendered).toBe(
      'Stored memories in this workspace (saved with `remember`; call `recall` with a key for its full value):\n' +
        Array.from({ length: 24 }, (_, i) => `- k${61 - i}: d${61 - i}`).join('\n') +
        '\n37 more not shown; `list_memories` lists them all.',
    );
  });
});

describe('persistence round-trip', () => {
  it('slimPersistMessages + chatMessagesFromSlim round-trips turnContext byte-identically', () => {
    const msgs: ChatMessage[] = [
      {
        role: 'user',
        content: 'hello',
        turnContext:
          '[Forge turn context, as of this message]\n- Active file: /a.ts\n[/Forge turn context, as of this message]',
      },
      { role: 'assistant', content: 'hi' },
    ];
    const slim = slimPersistMessages(msgs);
    const restored = chatMessagesFromSlim(slim);
    expect(restored[0]?.turnContext).toBe(msgs[0].turnContext);
  });
});
