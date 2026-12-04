import type { Memento } from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  isPlanFinished,
  makeUpdatePlanTool,
  PLAN_RENDER_MAX_CHARS,
  renderPlan,
} from '../../src/tools/planTools';
import {
  loadSidebarSession,
  runtimeToPersisted,
  saveSidebarSession,
  SESSION_KEY_V1,
  type ConversationPlan,
  type PlanItem,
  type SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import { PLAN_ITEM_MAX_CHARS, PLAN_MAX_ITEMS } from '../../src/tools/planLimits';
import type { ChatMessage } from '../../src/llm/types';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { injectTurnContext } from '../../src/sidebar/turn/turnContext';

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

const ITEMS: PlanItem[] = [
  { text: 'write the ledger', status: 'done' },
  { text: 'wire the snapshot', status: 'active' },
  { text: 'add tests', status: 'pending' },
];

/** What a model sends for `ITEMS` since 2026-11-28 (note D's input shape). */
const NEW_PLAN = [
  { step: 'write the ledger', status: 'completed' },
  { step: 'wire the snapshot', status: 'in_progress' },
  { step: 'add tests', status: 'pending' },
];

function context(): { ctx: ToolHandlerContext; written: PlanItem[][] } {
  const written: PlanItem[][] = [];
  return {
    written,
    ctx: {
      beforeMutate: () => undefined,
      setPlan: (items) => written.push(items),
    },
  };
}

describe('update_plan', () => {
  it('records a valid plan through the host-supplied callback', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler({ plan: NEW_PLAN }, ctx);
    expect(written).toEqual([ITEMS]);
    expect(result).toBe('Plan recorded: 3 items, 1 completed.');
  });

  it('keeps an all-completed plan and returns the finished-plan reply verbatim', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const plan = NEW_PLAN.map((entry) => ({ ...entry, status: 'completed' as const }));

    const result = await tool.handler({ plan }, ctx);

    expect(result).toBe(
      'Plan recorded: all 3 items completed. Forge stops showing it from the next turn. If more work comes, start a new plan with update_plan.',
    );
    expect(written).toEqual([ITEMS.map((item) => ({ ...item, status: 'done' as const }))]);
  });

  it('is auto-approved and read-permissioned, so marking work done is never gated', () => {
    const tool = makeUpdatePlanTool();
    expect(tool.autoApprove).toBe(true);
    expect(tool.permission).toBe('read');
    expect(tool.mutation).toBeUndefined();
  });

  it('rejects an over-long list and reports the actual count and limit', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const plan = Array.from({ length: PLAN_MAX_ITEMS + 1 }, (_, i) => ({
      step: `task ${i}`,
      status: 'pending' as const,
    }));
    const result = await tool.handler({ plan }, ctx);
    expect(result).toContain('21 steps');
    expect(result).toContain(`limit is ${PLAN_MAX_ITEMS}`);
    if (typeof result !== 'string') throw new Error('Expected a text tool result.');
    expect(result.length).toBeLessThanOrEqual(200);
    expect(written).toEqual([]);
  });

  it('accepts the step limit and rejects the next character with its path and length', async () => {
    const tool = makeUpdatePlanTool();
    const accepted = context();
    const step = 'x'.repeat(PLAN_ITEM_MAX_CHARS);
    expect(await tool.handler({ plan: [{ step, status: 'pending' }] }, accepted.ctx)).toContain(
      'Plan recorded: 1 items',
    );
    expect(accepted.written).toEqual([[{ text: step, status: 'pending' }]]);

    const rejected = context();
    const invalidLength = PLAN_ITEM_MAX_CHARS + 1;
    const result = await tool.handler(
      { plan: [{ step: 'x'.repeat(invalidLength), status: 'pending' }] },
      rejected.ctx,
    );
    expect(result).toContain(`plan[0].step is ${invalidLength} characters`);
    expect(result).toContain(`limit is ${PLAN_ITEM_MAX_CHARS}`);
    if (typeof result !== 'string') throw new Error('Expected a text tool result.');
    expect(result.length).toBeLessThanOrEqual(200);
    expect(rejected.written).toEqual([]);
  });

  it('names an invalid status value and the allowed values', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler({ plan: [{ step: 'ok', status: 'doing' }] }, ctx);
    expect(result).toContain('"doing"');
    expect(result).toContain('pending, in_progress, or completed');
    if (typeof result !== 'string') throw new Error('Expected a text tool result.');
    expect(result.length).toBeLessThanOrEqual(200);
    expect(written).toEqual([]);
  });

  it('maps the three words a model sends onto the three that are stored', async () => {
    // Codex's `update_plan` vocabulary (docs/plans/STANDARD_TOOL_SHAPES_PLAN.md
    // note D): the model writes `pending`/`in_progress`/`completed`, and the
    // handler is the only place that turns them into the stored
    // `pending`/`active`/`done`. Nothing downstream learns a fourth state.
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    const result = await tool.handler(
      {
        plan: [
          { step: 'read the plan', status: 'in_progress' },
          { step: 'run the gate', status: 'completed' },
          { step: 'build the vsix', status: 'pending' },
        ],
      },
      ctx,
    );
    expect(written).toEqual([
      [
        { text: 'read the plan', status: 'active' },
        { text: 'run the gate', status: 'done' },
        { text: 'build the vsix', status: 'pending' },
      ],
    ]);
    expect(result).toBe('Plan recorded: 3 items, 1 completed.');
    // The advertised contract is the three words the tool takes — the old
    // stored words are refused at the door, not added to the enum.
    const properties = tool.definition.function.parameters?.properties as Record<
      string,
      Record<string, unknown>
    >;
    const item = (
      properties['plan'] as { items: { properties: Record<string, { enum: string[] }> } }
    ).items;
    expect(item.properties['status']?.enum).toEqual(['pending', 'in_progress', 'completed']);
    // And the accepted list stays strict: a word that means none of the three
    // is still refused.
    for (const word of ['doing', 'ongoing', 'complete', 'in progress']) {
      const refused = context();
      const text = await tool.handler({ plan: [{ step: 'ok', status: word }] }, refused.ctx);
      expect(text, word).toContain('is invalid; use pending, in_progress, or completed');
      expect(refused.written).toEqual([]);
    }
  });

  it('names an extra field and missing plan without exceeding the refusal limit', async () => {
    const tool = makeUpdatePlanTool();
    const extraField = await tool.handler(
      { plan: [{ step: 'ok', status: 'pending', id: 'task-1' }] },
      context().ctx,
    );
    expect(extraField).toContain('unexpected field "id" at plan[0]');
    if (typeof extraField !== 'string') throw new Error('Expected a text tool result.');
    expect(extraField.length).toBeLessThanOrEqual(200);

    const missingPlan = await tool.handler({}, context().ctx);
    expect(missingPlan).toContain('missing "plan"');
    if (typeof missingPlan !== 'string') throw new Error('Expected a text tool result.');
    expect(missingPlan.length).toBeLessThanOrEqual(200);
  });

  it('does not persist a rejected plan', async () => {
    const tool = makeUpdatePlanTool();
    const { ctx, written } = context();
    await tool.handler({ plan: [{ step: 'ok', status: 'pending', notes: 'x'.repeat(5000) }] }, ctx);
    expect(written).toEqual([]);
  });

  it('refuses rather than throwing when no conversation owns the call', async () => {
    const tool = makeUpdatePlanTool();
    const result = await tool.handler({ plan: NEW_PLAN }, { beforeMutate: () => undefined });
    expect(result).toContain('unavailable outside a conversation turn');
  });
});

describe('isPlanFinished', () => {
  it('requires at least one item and every item to be done', () => {
    expect(isPlanFinished([])).toBe(false);
    expect(isPlanFinished(ITEMS)).toBe(false);
    expect(isPlanFinished(ITEMS.map((item) => ({ ...item, status: 'done' as const })))).toBe(true);
  });
});

describe('renderPlan', () => {
  it('keeps the schema caps at 500 characters per item and 20 items', () => {
    expect(PLAN_ITEM_MAX_CHARS).toBe(500);
    expect(PLAN_MAX_ITEMS).toBe(20);
    const items = Array.from({ length: PLAN_MAX_ITEMS }, (_, index) => ({
      text: `${index}`.padEnd(PLAN_ITEM_MAX_CHARS, 'x'),
      status: 'pending' as const,
    }));
    expect(renderPlan(items)).toContain(items[19]!.text);
  });

  it('keeps the largest valid plan whole through turn-context injection', () => {
    const items: PlanItem[] = Array.from({ length: PLAN_MAX_ITEMS }, (_, index) => {
      const prefix = `item-${index + 1} `;
      return {
        text: prefix + 'x'.repeat(PLAN_ITEM_MAX_CHARS - prefix.length),
        status: 'active',
      };
    });
    const rendered = renderPlan(items);
    const injected = injectTurnContext([{ role: 'user', content: 'do the work' }], {
      plan: { items, updatedAt: 0 },
    });
    const output = injected.map((message) => message.content).join('\n');

    expect(items.every((item) => item.text.length === PLAN_ITEM_MAX_CHARS)).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(PLAN_RENDER_MAX_CHARS);
    for (const item of items) {
      expect(output).toContain(`- [>] in_progress: ${item.text}`);
    }
  });

  it('is a pure function of the items, so the clock cannot move the prompt', () => {
    // The age suffix used to be re-rendered every tool round. A turn that
    // crossed a minute boundary rewrote the prompt head mid-turn and dropped
    // the KV cache hit to zero for no reason the user could see.
    expect(renderPlan(ITEMS)).toBe(renderPlan(ITEMS));
    expect(renderPlan(ITEMS)).not.toMatch(/ago|just now|updated/);
  });

  it('marks each status distinctly, in the words the tool takes', () => {
    const text = renderPlan(ITEMS);
    expect(text).toContain('- [x] completed: write the ledger');
    expect(text).toContain('- [>] in_progress: wire the snapshot');
    expect(text).toContain('- [ ] pending: add tests');
  });
});

describe('plan persistence', () => {
  function session(plan?: ConversationPlan): SidebarRuntime {
    const conversation = {
      id: 'c1',
      title: 'Chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [] as ChatMessage[],
      ...(plan ? { plan } : {}),
    };
    return {
      activeConversationId: 'c1',
      conversations: [conversation],
      history: [{ ...conversation, id: 'h1' }],
    } as SidebarRuntime;
  }

  it('round-trips through save and load, for history as well as live tabs', async () => {
    // runtimeToPersisted maps conversations and history separately; a field
    // added to only one is silently dropped from archived chats.
    const store: Record<string, unknown> = {};
    const memento = makeMemento(store);
    // Awaiting the save settles the write: `persistMemento` chains every
    // memento write on one tail and `saveSidebarSession` awaits that chain, so
    // there is no clock guess left here.
    await saveSidebarSession(memento, session({ items: ITEMS, updatedAt: 1234 }));

    const loaded = loadSidebarSession(memento);
    expect(loaded.conversations[0]?.plan).toEqual({ items: ITEMS, updatedAt: 1234 });
    expect(loaded.history[0]?.plan).toEqual({ items: ITEMS, updatedAt: 1234 });
  });

  it('omits the field entirely when no plan exists', () => {
    const persisted = runtimeToPersisted(session());
    expect(persisted.conversations[0]).not.toHaveProperty('plan');
  });

  it('still loads a session recorded before plans existed', () => {
    const store: Record<string, unknown> = {
      [SESSION_KEY_V1]: {
        activeConversationId: 'c1',
        conversations: [{ id: 'c1', title: 'Chat', createdAt: 1, updatedAt: 2, messages: [] }],
      },
    };
    const loaded = loadSidebarSession(makeMemento(store));
    expect(loaded.conversations[0]?.plan).toBeUndefined();
  });

  it('reads back an alias recorded by a model as the status it meant', () => {
    // A plan is conversation state that survives a window, so the alias has to be
    // canonical on the way IN and not merely on the way out: a record that stored
    // `in_progress` would render as nothing in the webview and read as not-done
    // forever, which is a plan that silently stops being a ledger.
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
            plan: {
              items: [
                { text: 'read the plan', status: 'in_progress' },
                { text: 'run the gate', status: 'completed' },
              ],
              updatedAt: 1,
            },
          },
        ],
      },
    };
    const loaded = loadSidebarSession(makeMemento(store));
    expect(loaded.conversations[0]?.plan?.items).toEqual([
      { text: 'read the plan', status: 'active' },
      { text: 'run the gate', status: 'done' },
    ]);
    expect(isPlanFinished(loaded.conversations[0]?.plan?.items ?? [])).toBe(false);
  });

  it('drops a corrupted over-limit plan rather than re-injecting it every round', () => {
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
            plan: {
              items: Array.from({ length: 500 }, () => ({ text: 'x'.repeat(400), status: 'done' })),
              updatedAt: 1,
            },
          },
        ],
      },
    };
    const loaded = loadSidebarSession(makeMemento(store));
    expect(loaded.conversations[0]?.plan).toBeUndefined();
  });
});
