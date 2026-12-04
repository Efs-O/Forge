import { createTestToolRegistry } from '../support/testToolRegistry';
import type { Memento } from 'vscode';
import { describe, expect, it, vi } from 'vitest';
import { retiredShapeRefusal } from '../../src/tools/argumentAliases';
import { ALL_TOOL_PERMISSIONS, type ToolHandlerContext } from '../../src/tools/ToolRegistry';
import {
  PLAN_MODEL_WORDS,
  PLAN_RENDER_HEADER,
  makeUpdatePlanTool,
  renderPlan,
} from '../../src/tools/planTools';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { buildSummaryPrompt } from '../../src/sidebar/compaction/compactionPrompt';
import {
  SESSION_KEY_V1,
  loadSidebarSession,
  type PlanItem,
} from '../../src/sidebar/conversation/sessionTypes';
import { injectTurnContext } from '../../src/sidebar/turn/turnContext';
import type { ChatMessage } from '../../src/llm/types';

/**
 * `update_plan` takes Codex's shape since 2026-11-28
 * (docs/plans/STANDARD_TOOL_SHAPES_PLAN.md note D): the model writes
 * `plan: [{step, status}]` with `pending`/`in_progress`/`completed`, the
 * handler maps that onto the stored `PlanItem` (`text`, and the stored
 * `pending`/`active`/`done`), and every string that reaches a model says the
 * new words. The stored shape and its status words are unchanged, so a chat
 * saved before this change loads and renders as it always did.
 */

const REFUSAL =
  'Error: update_plan takes plan: [{step, status}] with status pending, in_progress or completed; items, text, active and done are gone.';

const allowed = new Set(ALL_TOOL_PERMISSIONS);

const OLD_SHAPES: Array<[string, Record<string, unknown>]> = [
  ['the old top-level list', { items: [{ text: 'read it', status: 'pending' }] }],
  ['the old field name inside the new list', { plan: [{ text: 'read it', status: 'pending' }] }],
  ['the old stored word for in progress', { plan: [{ step: 'read it', status: 'active' }] }],
  ['the old stored word for completed', { plan: [{ step: 'read it', status: 'done' }] }],
  [
    'the old field name and the old word together',
    { plan: [{ text: 'read it', status: 'done' }], items: [] },
  ],
];

function context(): { ctx: ToolHandlerContext; written: PlanItem[][] } {
  const written: PlanItem[][] = [];
  return {
    written,
    ctx: {
      beforeMutate: () => undefined,
      setPlan: (items) => written.push(items),
    } as ToolHandlerContext,
  };
}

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

describe('the retired update_plan shape', () => {
  it('is refused by the exact line, wherever the old field sits', () => {
    for (const [label, args] of OLD_SHAPES) {
      expect(retiredShapeRefusal('update_plan', args), label).toBe(REFUSAL);
    }
  });

  it('refuses an old status value in any entry, not just the first', () => {
    expect(
      retiredShapeRefusal('update_plan', {
        plan: [
          { step: 'one', status: 'completed' },
          { step: 'two', status: 'done' },
        ],
      }),
    ).toBe(REFUSAL);
  });

  it('judges only the status key, never the free text of a step', () => {
    // A step called "mark done items" is a perfectly good step, and an
    // explanation that happens to read "done" is not a status.
    expect(
      retiredShapeRefusal('update_plan', {
        plan: [
          { step: 'mark done items', status: 'pending' },
          { step: 'keep the active lane free', status: 'in_progress' },
        ],
      }),
    ).toBeUndefined();
    expect(
      retiredShapeRefusal('update_plan', {
        plan: [{ step: 'ship it', status: 'completed' }],
        explanation: 'done',
      }),
    ).toBeUndefined();
  });

  it('leaves the new shape alone, and does not reach other tools', () => {
    expect(
      retiredShapeRefusal('update_plan', {
        plan: [
          { step: 'a', status: 'in_progress' },
          { step: 'b', status: 'pending' },
        ],
      }),
    ).toBeUndefined();
    // `status` is a word other tools use; the row belongs to update_plan only.
    expect(retiredShapeRefusal('manage_jobs', { action: 'list' })).toBeUndefined();
  });

  it('is refused in preflight, before the handler and any approval card', () => {
    const registry = createTestToolRegistry();
    const planTool = makeUpdatePlanTool();
    const approval = vi.fn(planTool.approval);
    const handler = vi.fn(async () => 'ran');
    registry.register({ ...planTool, approval, handler });
    for (const [label, args] of OLD_SHAPES) {
      const preflight = preflightToolCall(
        {
          id: `call-${label.length}`,
          type: 'function',
          function: { name: 'update_plan', arguments: JSON.stringify(args) },
        },
        {
          toolRegistry: registry,
          allowed,
          convId: 'conv-1',
          signal: undefined,
          budget: undefined,
          unavailableTools: undefined,
          clankerMode: false,
        },
      );
      expect(preflight, label).toEqual({ kind: 'refused', result: REFUSAL });
    }
    expect(handler).not.toHaveBeenCalled();
    expect(approval).not.toHaveBeenCalled();
  });

  it('is refused by a direct ToolRegistry.dispatch, and setPlan never runs', async () => {
    const registry = createTestToolRegistry();
    const handler = vi.fn(async () => 'ran');
    registry.register({ ...makeUpdatePlanTool(), handler });
    const { ctx, written } = context();
    for (const [label, args] of OLD_SHAPES) {
      expect(await registry.dispatch('update_plan', args, allowed, ctx), label).toBe(REFUSAL);
    }
    expect(handler).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });
});

describe('the new shape stores the plan it always stored', () => {
  it('maps step to text and each new status to its stored value', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler(
      {
        plan: [
          { step: 'a', status: 'in_progress' },
          { step: 'b', status: 'pending' },
        ],
      },
      ctx,
    );
    expect(written).toEqual([
      [
        { text: 'a', status: 'active' },
        { text: 'b', status: 'pending' },
      ],
    ]);
    expect(result).toBe('Plan recorded: 2 items, 0 completed.');
  });

  it('gives the all-finished text when every step is completed', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler(
      {
        plan: [
          { step: 'a', status: 'completed' },
          { step: 'b', status: 'completed' },
        ],
      },
      ctx,
    );
    expect(written).toEqual([
      [
        { text: 'a', status: 'done' },
        { text: 'b', status: 'done' },
      ],
    ]);
    expect(result).toBe(
      'Plan recorded: all 2 items completed. Forge stops showing it from the next turn. If more work comes, start a new plan with update_plan.',
    );
  });

  it('echoes explanation in the result and does not store it', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler(
      {
        plan: [{ step: 'a', status: 'pending' }],
        explanation: 'the user added a third requirement',
      },
      ctx,
    );
    expect(result).toBe(
      'Plan recorded: 1 items, 0 completed. Explanation: the user added a third requirement',
    );
    // Only the mapped items reach the conversation: the explanation is not part
    // of the stored plan, so it cannot grow the re-injected block.
    expect(written).toEqual([[{ text: 'a', status: 'pending' }]]);
  });

  it('still accepts a step whose text contains a retired word', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler(
      { plan: [{ step: 'mark done items', status: 'pending' }] },
      ctx,
    );
    expect(written).toEqual([[{ text: 'mark done items', status: 'pending' }]]);
    expect(result).toBe('Plan recorded: 1 items, 0 completed.');
  });

  it('refuses a status the tool does not take, naming the path', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler({ plan: [{ step: 'a', status: 'ongoing' }] }, ctx);
    if (typeof result !== 'string') throw new Error('expected text refusal');
    expect(result).toContain(
      'plan[0].status "ongoing" is invalid; use pending, in_progress, or completed.',
    );
    expect(result.length).toBeLessThanOrEqual(200);
    expect(written).toEqual([]);
  });
});

describe('every model-facing text says the new words', () => {
  const stored: PlanItem[] = [
    { text: 'write the ledger', status: 'done' },
    { text: 'wire the snapshot', status: 'active' },
    { text: 'add tests', status: 'pending' },
  ];

  it('renders the plan block with completed, in_progress and pending', () => {
    expect(renderPlan(stored)).toBe(
      `${PLAN_RENDER_HEADER}\n` +
        '- [x] completed: write the ledger\n' +
        '- [>] in_progress: wire the snapshot\n' +
        '- [ ] pending: add tests',
    );
    expect(renderPlan(stored)).not.toMatch(/\bdone\b|\bin progress\b/);
  });

  it("renders the next turn's plan block from a chat stored as active/done", () => {
    // The stored words never reach the model any more, so a chat written
    // before this change reads back in the vocabulary the tool now teaches.
    const store: Record<string, unknown> = {
      [SESSION_KEY_V1]: {
        activeConversationId: 'c1',
        conversations: [
          {
            id: 'c1',
            title: 'Chat',
            createdAt: 1,
            updatedAt: 2,
            messages: [],
            plan: { items: stored, updatedAt: 1 },
          },
        ],
      },
    };
    const loaded = loadSidebarSession(makeMemento(store));
    const plan = loaded.conversations[0]?.plan;
    expect(plan?.items).toEqual(stored);
    const output = injectTurnContext([{ role: 'user', content: 'continue' }], {
      plan,
    })
      .map((message) => message.content)
      .join('\n');
    expect(output).toContain('- [x] completed: write the ledger');
    expect(output).toContain('- [>] in_progress: wire the snapshot');
    expect(output).not.toContain('- [x] done:');
    expect(output).not.toContain('- [>] in progress:');
  });

  it('labels the compaction snapshot with the new words', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'the original request' },
      { role: 'assistant', content: 'the answer' },
    ];
    const prompt = buildSummaryPrompt('test local time', undefined, messages, '', '', stored);
    expect(prompt).toContain('- [completed] write the ledger');
    expect(prompt).toContain('- [in_progress] wire the snapshot');
    expect(prompt).toContain('- [pending] add tests');
    expect(prompt).not.toContain('- [done]');
    expect(prompt).not.toContain('- [active]');
  });

  it('names the new words in the guidance, the retry rule and the status map', () => {
    expect(PLAN_MODEL_WORDS).toEqual({
      done: 'completed',
      active: 'in_progress',
      pending: 'pending',
    });
    const tool = makeUpdatePlanTool();
    const refused = tool.definition.function.parameters as unknown as {
      properties: { plan: { items: { properties: { status: { enum: string[] } } } } };
    };
    expect(refused.properties.plan.items.properties.status.enum).toEqual([
      'pending',
      'in_progress',
      'completed',
    ]);
  });

  it('says the one-in_progress rule belongs to this chat alone', () => {
    // A GLM quiz read "exactly one in_progress" as a repo-wide rule and refused
    // to run two lanes. Plans live in one conversation's state, so the field
    // has to say whose plan it means.
    const status = makeUpdatePlanTool().definition.function.parameters as unknown as {
      properties: { plan: { items: { properties: { status: { description: string } } } } };
    };
    expect(status.properties.plan.items.properties.status.description).toBe(
      'Exactly one step should be "in_progress" at a time. Plans are per chat: other chats and lanes keep their own, so this rule covers only this chat.',
    );
  });
});
