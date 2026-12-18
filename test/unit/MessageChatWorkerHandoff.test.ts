/**
 * Step C of `docs/plans/AGENT_HANDOFF_SIMPLIFY_PLAN.md`: `message_chat action:new`
 * is the one path that starts a worker, so it carries what `ask_local_agent` used
 * to carry — the GPU card, the model-slot check, the external-engine refusal — and
 * the two things it never had: an unattended opener that waits for the answer, and
 * a way to take Clanker away from a child.
 *
 * Every sentence the plan writes in backticks is pinned here with `toBe`, because
 * the plan, the docs and the owner's eye all read the same words.
 */

import { describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import type { ForgeConversationSummary, ForgeHostStatus } from '../../src/sidebar/ForgeHostFacade';
import type { ChatMessageDelivery } from '../../src/sidebar/backgroundExitNotice';
import type { ForgeRequestOutcome } from '../../src/sidebar/turn/turnOutcome';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import {
  chainStartOrigin,
  createWorkerChatWake,
  notifyConversationSettled,
  workerWakeSuppression,
} from '../../src/chat/workerChatWake';
import { exfilTaintTestStore, markConversationReadUntrusted } from '../support/stateStores';
import {
  newChatApproval,
  newChatLoadRefusal,
  senderModelOf,
} from '../../src/tools/messageChatApproval';
import {
  externalPrimaryConflict,
  externalPrimaryRefusal,
  handoffModelTarget,
  isSameConfiguredModel,
} from '../../src/tools/messageChatModelGates';
import { messageChatDefinition } from '../../src/tools/messageChatSchema';
import { makeMessageChatTool, type MessageChatSidebar } from '../../src/tools/messageChatTool';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { testConfig } from '../support/configFixture';
import { testConversationSummary, testHostStatus } from '../support/hostFacadeFixtures';

/** The plan's C2 sentence, verbatim, for the fixture model named below. A reword
 *  here or in the plan is a drift this `toBe` catches; a `toContain` would let a
 *  prefix pass while the tail quietly changed. */
const C2_REFUSAL =
  "worker needs the GPU that this chat's engine holds, so it cannot start while this chat " +
  "runs. Use this chat's model or a cloud model (list_agent_targets).";

/** The wait the C3 tests need to see: the handler is async, so a fact that only
 *  becomes true several microtasks in has to be polled, not guessed. */
async function waitUntil(cond: () => boolean, what: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (!cond()) throw new Error(what);
    },
    { timeout: 1_000, interval: 5 },
  );
}

function conversation(
  id: string,
  title: string,
  activeModel: string | null = 'primary',
): ForgeConversationSummary {
  return testConversationSummary({
    id,
    title,
    activeModel,
  });
}

/** Five models, five answers: `primary` is what this chat runs on, `worker` would
 *  load a second set of weights, `cloudy` bills per call, `strata` and
 *  `strata-alt` are managed engines on two endpoints, and `strata-twin` is a second
 *  config entry for the SAME server process. */
function config(models?: ForgeConfig['models'], newChatsPerHour?: number): ForgeConfig {
  return testConfig({
    models:
      models ??
      ([
        { name: 'primary' },
        { name: 'worker' },
        { name: 'cloudy', provider: 'openai' },
        {
          name: 'strata',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8091/v1',
          unload_path: 'N:/Strata/stop-strata.bat',
        },
        {
          name: 'strata-alt',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8092/v1',
          unload_path: 'N:/Strata/stop-strata-alt.bat',
        },
        {
          name: 'strata-twin',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8091/v1',
        },
      ] as ForgeConfig['models']),
    active_model: 'primary',
    // The owner's dial on how many workers one chat may open. A test that wants
    // to prove a refused call burned nothing sets it to 1: the next `new` that
    // should pass then either passes or reads as the limit.
    permissions: {
      chats: {
        new_chat: true,
        steer: false,
        new_chats_per_hour: newChatsPerHour ?? 100,
      },
    },
  });
}

describe('what a worker model costs', () => {
  it('knows which names load weights and which do not', () => {
    const cfg = config();
    expect(handoffModelTarget(cfg, 'worker')).toEqual({
      name: 'worker',
      usesGpu: true,
      managedExternal: false,
    });
    expect(handoffModelTarget(cfg, 'cloudy')?.usesGpu).toBe(false);
    expect(handoffModelTarget(cfg, 'strata')).toEqual({
      name: 'strata',
      usesGpu: true,
      managedExternal: true,
    });
    expect(handoffModelTarget(cfg, 'no-such-model')).toBeUndefined();
  });

  it('reads an alias, a short name or a profile as the chat own model, not as a second load', () => {
    const cfg = config([
      { name: 'primary', short_names: ['prim'] },
      { name: 'worker' },
    ] as ForgeConfig['models']);
    expect(isSameConfiguredModel(cfg, 'primary', 'prim')).toBe(true);
    expect(isSameConfiguredModel(cfg, 'primary', 'primary@fast')).toBe(true);
    expect(isSameConfiguredModel(cfg, 'primary', 'worker')).toBe(false);
    expect(isSameConfiguredModel(cfg, undefined, 'worker')).toBe(false);
  });

  it('shows the GPU card for a second local model, keyed to that model', () => {
    const decision = newChatApproval({
      config: config(),
      requestedModel: 'worker',
      senderModel: 'primary',
      conversationId: 'card-1',
    });
    expect(decision.card).toBe(true);
    if (!decision.card) throw new Error('expected a card');
    expect(decision.approvalKey).toBe('delegate:worker');
    expect(decision.detail).toContain('GPU memory');
    // T5: the key is the model's own, so "Allow for this chat" on one model can
    // never answer another model's card, nor the `steer` card (which has no key).
    const other = newChatApproval({
      config: config(),
      requestedModel: 'strata-alt',
      senderModel: 'primary',
      conversationId: 'card-1',
    });
    expect(other.card).toBe(true);
    if (!other.card) throw new Error('expected a card');
    expect(other.approvalKey).toBe('delegate:strata-alt');
  });

  it('asks nothing for the chat own model, nor for a cloud model in a clean chat', () => {
    const cfg = config();
    expect(
      newChatApproval({
        config: cfg,
        requestedModel: 'primary',
        senderModel: 'primary',
        conversationId: 'card-2',
      }).card,
    ).toBe(false);
    expect(
      newChatApproval({
        config: cfg,
        requestedModel: 'cloudy',
        senderModel: 'primary',
        conversationId: 'card-2',
      }).card,
    ).toBe(false);
    // No `model` at all means this chat's model, so it is the same no-load case.
    expect(
      newChatApproval({ config: cfg, senderModel: 'primary', conversationId: 'card-2' }).card,
    ).toBe(false);
  });

  it('asks the keyed egress card for a cloud worker once this chat took in outside content', () => {
    markConversationReadUntrusted('card-3');
    const decision = newChatApproval({
      config: config(),
      requestedModel: 'cloudy',
      senderModel: 'primary',
      conversationId: 'card-3',
      exfilTaint: exfilTaintTestStore,
    });
    expect(decision.card).toBe(true);
    if (!decision.card) throw new Error('expected a card');
    expect(decision.approvalKey).toBe('delegate:cloudy');
    expect(decision.detail).toContain('bills per call');
  });

  it('asks nothing the handler would then refuse outright', () => {
    // C2: this chat runs on a managed external engine, so a second local model
    // cannot start at all. A card answered for a call that refuses is a card that
    // told the owner something that was never going to happen.
    expect(
      newChatApproval({
        config: config(),
        requestedModel: 'worker',
        senderModel: 'strata',
        conversationId: 'card-4',
      }).card,
    ).toBe(false);
  });

  it('reads the sender own model from the sidebar status, and nothing when it cannot', () => {
    const status: ForgeHostStatus = testHostStatus({
      activeConversationId: 'sender',
      conversations: [conversation('sender', 'Sender', 'primary')],
      requestChains: [],
      streamingConversationIds: [],
    });
    const facade = { status: () => status };
    expect(senderModelOf(facade, 'sender')).toBe('primary');
    expect(senderModelOf(facade, 'absent')).toBeUndefined();
    expect(senderModelOf(undefined, 'sender')).toBeUndefined();
    expect(
      senderModelOf(
        {
          status: () => {
            throw new Error('sidebar closed');
          },
        },
        'sender',
      ),
    ).toBeUndefined();
  });
});

/** The C2 card case: two engines that claim different cards. `gpus` lives on the
 *  engine, because `modelSchema.ts` refuses it on a model entry, so the fixture
 *  builds both engines and points the models at them; `mergeGroupsIntoModel`
 *  folds each engine's cards onto its model, which is what the gate reads. */
function cardConfig(): ForgeConfig {
  return testConfig({
    models: [
      { name: 'primary' },
      // A local load, the one case the pool refuses whatever the cards are.
      { name: 'worker' },
      // This chat's engine: the production pair.
      {
        name: 'strata',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091/v1',
        unload_path: 'N:/Strata/stop-strata.bat',
        engine: 'prod-pair',
      },
      // Same origin as `strata`, so no second holder starts whatever the cards.
      {
        name: 'strata-twin-card',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091/v1',
        unload_path: 'N:/Strata/stop-strata-twin.bat',
        engine: 'prod-pair',
      },
      // A different origin, on the 3060 alone: the case the pool allows.
      {
        name: 'strata-3060',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8092/v1',
        unload_path: 'N:/Strata/stop-strata-3060.bat',
        engine: 'coder-3060',
      },
      // A different origin that shares card 1 with the sender.
      {
        name: 'strata-shared',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8093/v1',
        unload_path: 'N:/Strata/stop-strata-shared.bat',
        engine: 'prod-and-3060',
      },
      // An engine that says nothing about cards, so it overlaps everything.
      {
        name: 'strata-silent',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8094/v1',
        unload_path: 'N:/Strata/stop-strata-silent.bat',
        engine: 'silent',
      },
    ] as ForgeConfig['models'],
    engines: {
      'prod-pair': { gpus: [0, 1] },
      'coder-3060': { gpus: [2] },
      'prod-and-3060': { gpus: [1, 2] },
      silent: {},
    },
  } as Partial<ForgeConfig>);
}

describe('C2 cards: a second engine on cards of its own', () => {
  const cfg = cardConfig();

  it('lets a disjoint engine through, and refuses one that shares a card', () => {
    expect(externalPrimaryConflict(cfg, 'strata', target(cfg, 'strata-3060'))).toBe(false);
    expect(externalPrimaryConflict(cfg, 'strata', target(cfg, 'strata-shared'))).toBe(true);
    // Same server process: allowed whatever the cards are.
    expect(externalPrimaryConflict(cfg, 'strata', target(cfg, 'strata-twin-card'))).toBe(false);
  });

  it('refuses everything when either engine names no cards', () => {
    // `gpusOverlap` reads a missing answer as "wants every card", the behaviour
    // every config had before the field existed, so this fails closed.
    expect(externalPrimaryConflict(cfg, 'strata', target(cfg, 'strata-silent'))).toBe(true);
    expect(externalPrimaryConflict(cfg, 'strata-silent', target(cfg, 'strata-3060'))).toBe(true);
  });

  it('still shows the GPU card for an allowed disjoint engine, keyed to that model', () => {
    // A8: the engine really does start, so the card must still be asked for — the
    // gate letting the call through does not retire the card.
    const decision = newChatApproval({
      config: cfg,
      requestedModel: 'strata-3060',
      senderModel: 'strata',
      conversationId: 'card-cards-1',
    });
    expect(decision.card).toBe(true);
    if (!decision.card) throw new Error('expected a card');
    expect(decision.approvalKey).toBe('delegate:strata-3060');
    expect(decision.detail).toContain('GPU memory');
  });

  it('still refuses a local load whatever the cards are', () => {
    // A local load with a live hold is refused by the pool itself, so the card
    // comparison must not be able to wave it through.
    expect(
      newChatLoadRefusal({
        config: cfg,
        requestedModel: 'worker',
        senderModel: 'strata',
        pool: undefined,
      }),
    ).toBe(C2_REFUSAL);
  });

  function target(cfg: ForgeConfig, name: string) {
    const found = handoffModelTarget(cfg, name);
    if (!found) throw new Error(`fixture model missing: ${name}`);
    return found;
  }
});

describe('C2: the external-engine primary holds the GPU', () => {
  const cfg = config();

  it('refuses another local model with the plan sentence, word for word', () => {
    const target = handoffModelTarget(cfg, 'worker');
    if (!target) throw new Error('fixture model missing');
    expect(externalPrimaryConflict(cfg, 'strata', target)).toBe(true);
    expect(externalPrimaryRefusal('worker')).toBe(C2_REFUSAL);
    expect(
      newChatLoadRefusal({
        config: cfg,
        requestedModel: 'worker',
        senderModel: 'strata',
        pool: undefined,
      }),
    ).toBe(C2_REFUSAL);
  });

  it('refuses another managed engine on a different endpoint, not one on the same server', () => {
    const alt = handoffModelTarget(cfg, 'strata-alt');
    const twin = handoffModelTarget(cfg, 'strata-twin');
    if (!alt || !twin) throw new Error('fixture models missing');
    expect(externalPrimaryConflict(cfg, 'strata', alt)).toBe(true);
    // Same origin: the same server process, so no second holder starts.
    expect(externalPrimaryConflict(cfg, 'strata', twin)).toBe(false);
    expect(
      newChatLoadRefusal({
        config: cfg,
        requestedModel: 'strata-twin',
        senderModel: 'strata',
        pool: undefined,
      }),
    ).toBeUndefined();
  });

  it('lets the chat own model and a cloud model through', () => {
    expect(
      newChatLoadRefusal({
        config: cfg,
        requestedModel: 'strata',
        senderModel: 'strata',
        pool: undefined,
      }),
    ).toBeUndefined();
    expect(
      newChatLoadRefusal({
        config: cfg,
        requestedModel: 'cloudy',
        senderModel: 'strata',
        pool: undefined,
      }),
    ).toBeUndefined();
  });
});

/** What a `message_chat` call answers, whichever way the handler ends it. Today a
 *  refusal is a returned string; a throw would reach the model as the same words,
 *  so the assertion is about the sentence, not the mechanism that carries it. */
async function sayNew(
  tool: ReturnType<typeof makeMessageChatTool>,
  args: Record<string, unknown>,
  ctx: ToolHandlerContext,
): Promise<string> {
  return await tool.handler(args, ctx).then(
    (text) => String(text),
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

describe('C2 through the handler: an external-engine primary holds the GPU', () => {
  it.each([
    { mode: 'attended' as const, unattended: false },
    { mode: 'unattended' as const, unattended: true },
  ])(
    'refuses a second local model for an $mode sender, word for word, and starts nothing',
    async ({ unattended }) => {
      const marker = unattended
        ? unattendedConversations.mark('sender', { jobId: 'nightly', jobName: 'Nightly' })
        : undefined;
      try {
        // The sender runs on a managed external engine, and the new-chat dial is
        // at 1, so a counter this call burned would show up as the limit on the
        // call that comes after it. The worker settles inside its delivery, which
        // is what lets the unattended follow-up return instead of waiting.
        const { tool, sidebar, facade } = rig({
          senderModel: 'strata',
          newChatsPerHour: 1,
          answer: 'done',
          settleInsideDelivery: { kind: 'completed', finalText: 'done' },
        });
        const refusal = await sayNew(
          tool,
          { action: 'new', message: 'Review this.', model: 'worker' },
          context(),
        );
        expect(refusal).toBe(C2_REFUSAL);
        // Nothing was started: no chat, no first message, and the chat-cap
        // preflight never ran, so nothing was counted.
        expect(facade.createConversation).not.toHaveBeenCalled();
        expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
        expect(facade.chatCapBlockers).not.toHaveBeenCalled();
        // The counter this refusal did not burn: the same chat, on its own model,
        // has nothing to refuse, so the one chat the dial allows is still open to
        // it. Had the refusal counted, this would read as the limit instead.
        const after = await sayNew(tool, { action: 'new', message: 'Own model.' }, context());
        expect(after).toContain('Opened');
        // The mode is real, not a flag the handler ignored: an unattended opener
        // got the worker's answer inside its own result, an attended one did not.
        expect(after).toContain(unattended ? 'answered:' : 'model strata');
        expect(facade.createConversation).toHaveBeenCalledTimes(1);
        // Control on the dial itself: the second new chat in the same window is
        // the limit, so the pass above proves the refusal counted nothing, rather
        // than a dial that never bites.
        const second = await sayNew(tool, { action: 'new', message: 'One too many.' }, context());
        expect(second).toContain('new-chat-per');
        // Control on the zero above: the cap check the refusal skipped does run
        // on a real attempt (once, for the one chat that got that far), so the
        // earlier zero is the refusal, not a fake that never fires.
        expect(facade.chatCapBlockers).toHaveBeenCalledTimes(1);
      } finally {
        marker?.dispose();
      }
    },
  );
});

describe('C1: the model-slot check', () => {
  const realReason =
    'No free backend slot for delegation target "second": all 1 slot(s) are in use ' +
    '(max_simultaneous_models) and loading it would evict a resident model.';

  it('refuses a second local model over the limit, naming what is loaded', () => {
    const pool = {
      canDelegate: vi.fn(() => ({ safe: false, reason: realReason })),
      loadedModelNames: () => ['primary', 'worker'],
    };
    const refusal = newChatLoadRefusal({
      config: config(),
      requestedModel: 'strata-alt',
      senderModel: 'primary',
      pool: pool as unknown as Parameters<typeof newChatLoadRefusal>[0]['pool'],
    });
    expect(refusal).toContain(realReason);
    expect(refusal).toContain('Loaded here: primary, worker');
    expect(refusal).toContain('Nothing was created and no counter was used.');
    expect(pool.canDelegate).toHaveBeenCalledWith('primary', 'strata-alt');
  });

  it('asks nothing of a model that occupies no slot here', () => {
    const pool = {
      canDelegate: vi.fn(() => ({ safe: false, reason: realReason })),
      loadedModelNames: () => ['primary'],
    };
    expect(
      newChatLoadRefusal({
        config: config(),
        requestedModel: 'cloudy',
        senderModel: 'primary',
        pool: pool as unknown as Parameters<typeof newChatLoadRefusal>[0]['pool'],
      }),
    ).toBeUndefined();
    expect(pool.canDelegate).not.toHaveBeenCalled();
  });

  it('asks nothing when the tool is handed no pool', () => {
    // The pool now reaches `message_chat` as `getBackendPool`, so there is no
    // registration left to guard: a window with no slot table simply passes
    // undefined, and `newChatLoadRefusal` answers "ask nothing" for it.
    expect(
      newChatLoadRefusal({
        config: config(),
        requestedModel: 'strata-alt',
        senderModel: 'primary',
        pool: undefined,
      }),
    ).toBeUndefined();
  });
});

/** What `message_chat action:new` reaches the sidebar through, with the two pieces
 *  C3 needs: a created chat that can be settled, and an answer that can be read
 *  back out of it the way `view` reads it. The sender's own model and the
 *  new-chat dial are settable so a refusal's "costs nothing" claim can be shown
 *  against the same fakes that let a call through. */
function rig(
  options: {
    answer?: string;
    /** Fire the worker's settle from inside `deliverChatMessage`, before the
     *  delivery promise resolves — the shape a worker that answers fast really is. */
    settleInsideDelivery?: ForgeRequestOutcome;
    clanker?: boolean;
    /** What this chat runs on, as the sidebar reports it. */
    senderModel?: string;
    /** The owner's dial on new chats per window, so a test can prove a refused
     *  call burned none: with 1, the next `new` that should pass reads as either
     *  a pass or the limit. */
    newChatsPerHour?: number;
  } = {},
) {
  const state: ForgeHostStatus = testHostStatus({
    activeConversationId: 'sender',
    conversations: [conversation('sender', 'Sender', options.senderModel ?? 'primary')],
    requestChains: [],
    streamingConversationIds: [],
  });
  const created: { id: string; options: Record<string, unknown> }[] = [];
  let index = 0;
  const createConversation = vi.fn(async (opts?: Record<string, unknown>) => {
    index += 1;
    const id = 'new-' + index;
    created.push({ id, options: opts ?? {} });
    state.conversations.push(conversation(id, 'Created ' + index));
    return conversation(id, 'Created ' + index);
  });
  const recentExchanges = vi.fn((_id: string, _limit: number) =>
    options.answer === undefined ? [] : [{ prompt: 'the task', answer: options.answer }],
  );
  const chatCapBlockers = vi.fn(() => []);
  const facade = {
    status: () => state,
    emitHostActivity: vi.fn(),
    chatCapBlockers,
    createConversation,
    setConversationModel: vi.fn(async () => undefined),
    applyAutoTitle: vi.fn(() => true),
    recentExchanges,
    showConversationNotice: vi.fn(),
    clankerMode: (id: string) => options.clanker === true && id !== 'worker',
  };
  const sidebar = {
    getHostFacade: () => facade,
    deliverChatMessage: vi.fn(async (_text: string, id: string) => {
      if (options.settleInsideDelivery) {
        // Synchronous on purpose: `notifyConversationSettled` invokes its
        // listeners before its first await, so a subscription made after the
        // send would miss this settle entirely.
        void notifyConversationSettled(id, options.settleInsideDelivery);
      }
      return { kind: 'turn' } satisfies ChatMessageDelivery;
    }),
  } as unknown as MessageChatSidebar;
  const tool = makeMessageChatTool({
    getSidebar: () => sidebar,
    getConfig: () => config(undefined, options.newChatsPerHour),
  });
  return { state, sidebar, tool, created, facade };
}

function context(conversationId = 'sender', signal?: AbortSignal): ToolHandlerContext {
  return { beforeMutate: vi.fn(), conversationId, ...(signal ? { abortSignal: signal } : {}) };
}

describe('C3: an unattended opener gets the answer inside the run', () => {
  it('returns the worker answer as its own result, and holds the wake for that worker', async () => {
    const marker = unattendedConversations.mark('sender', { jobId: 'nightly', jobName: 'Nightly' });
    const { tool } = rig({ answer: 'The review is done; two notes.' });
    const routed: string[] = [];
    const wake = createWorkerChatWake({
      openConversations: () =>
        [
          {
            id: 'new-1',
            title: 'Worker',
            opened_by: 'sender',
            messages: [],
          },
          { id: 'sender', title: 'Sender', messages: [] },
        ] as unknown as readonly ConversationRuntime[],
      routeInternal: (text) => routed.push(text),
    });
    const running = tool.handler({ action: 'new', message: 'Review this.' }, context());
    await waitUntil(
      () => workerWakeSuppression.isSuppressed('new-1'),
      'the wait went unregistered',
    );
    // The answer is already coming to this chat, so the wake that says "your
    // worker finished" would be the same text twice for a job nobody reads.
    // void: wake() is fire-and-forget here; the assertion is that nothing was routed.
    void wake('new-1', { kind: 'completed', finalText: 'The review is done; two notes.' });
    expect(routed).toEqual([]);
    await notifyConversationSettled('new-1', {
      kind: 'completed',
      finalText: 'The review is done; two notes.',
    });
    const result = (await running) as string;
    expect(result).toContain('The review is done; two notes.');
    // The wake comes back the moment the wait ends: a parent that stopped waiting
    // still gets told, once, when the worker finishes.
    expect(workerWakeSuppression.isSuppressed('new-1')).toBe(false);
    // L2-a: this settle stands for a chain the opener started, so it gets the
    // chain-start mark `runSendChain` would have set; the wake routes once.
    chainStartOrigin.mark('new-1', true);
    // void: wake() is fire-and-forget here; the assertion reads the routed list.
    void wake('new-1', { kind: 'completed', finalText: 'late' });
    expect(routed).toHaveLength(1);
    marker.dispose();
  });

  it('catches a worker that settles before the delivery promise resolves (subscribe-first)', async () => {
    const marker = unattendedConversations.mark('sender', { jobId: 'nightly', jobName: 'Nightly' });
    const { tool } = rig({
      answer: 'Answered before the send was even confirmed.',
      settleInsideDelivery: {
        kind: 'completed',
        finalText: 'Answered before the send was even confirmed.',
      },
    });
    const result = (await tool.handler(
      { action: 'new', message: 'Review this.' },
      context(),
    )) as string;
    expect(result).toContain('Answered before the send was even confirmed.');
    marker.dispose();
  });

  it('ends with the non-answer sentence for every kind that is not an answer', async () => {
    const marker = unattendedConversations.mark('sender', { jobId: 'nightly', jobName: 'Nightly' });
    try {
      for (const kind of ['cancelled', 'interrupted', 'failed'] as const) {
        const { tool } = rig();
        const running = tool.handler({ action: 'new', message: 'Review this.' }, context());
        await waitUntil(() => workerWakeSuppression.isSuppressed('new-1'), kind);
        await notifyConversationSettled('new-1', {
          kind,
          ...(kind === 'failed' ? { error: 'provider went away' } : {}),
        } as ForgeRequestOutcome);
        const result = (await running) as string;
        expect(result, kind).toBe(`the worker chat new-1 ended without an answer (${kind})`);
      }
    } finally {
      marker.dispose();
    }
  });

  it('says so, with the chat id, when the parent turn stops waiting', async () => {
    const marker = unattendedConversations.mark('sender', { jobId: 'nightly', jobName: 'Nightly' });
    const controller = new AbortController();
    const { tool } = rig({ answer: 'too late' });
    const running = tool.handler(
      { action: 'new', message: 'Review this.' },
      context('sender', controller.signal),
    );
    await waitUntil(
      () => workerWakeSuppression.isSuppressed('new-1'),
      'the wait went unregistered',
    );
    controller.abort();
    const result = (await running) as string;
    expect(result).toContain('Still running');
    expect(result).toContain('new-1');
    expect(result).not.toContain('too late');
    // A worker the parent stopped watching wakes it again when it finishes.
    expect(workerWakeSuppression.isSuppressed('new-1')).toBe(false);
    marker.dispose();
  });

  it('leaves an attended opener alone: the result is the delivery line, at once', async () => {
    const { tool } = rig({ answer: 'an answer nobody waited for' });
    const result = (await tool.handler(
      { action: 'new', message: 'Review this.' },
      context(),
    )) as string;
    expect(result).toContain('Opened');
    expect(result).not.toContain('an answer nobody waited for');
    expect(workerWakeSuppression.isSuppressed('new-1')).toBe(false);
  });
});

describe('the shape of the call (C4, C5)', () => {
  it('opens the child with Clanker off when asked, and never the other way', async () => {
    const armed = rig({ clanker: true });
    await armed.tool.handler({ action: 'new', message: 'Review this.', clanker: false }, context());
    expect(armed.created[0]?.options).toMatchObject({ openedBy: 'sender', clanker: false });
    const plain = rig({ clanker: true });
    await plain.tool.handler({ action: 'new', message: 'Review this.' }, context());
    expect(plain.created[0]?.options).not.toHaveProperty('clanker');
  });

  it('refuses clanker true, and clanker on any other action', async () => {
    const { tool } = rig();
    await expect(
      tool.handler({ action: 'new', message: 'x', clanker: true }, context()),
    ).rejects.toThrow(/clanker takes false only/);
    await expect(
      tool.handler({ action: 'send', to: 'sender', message: 'x', clanker: false }, context()),
    ).rejects.toThrow(/clanker is only for new/);
  });

  it('advertises the plan opening sentence, the action list, and the clanker line', () => {
    const definition = messageChatDefinition({ newChat: true, steer: true });
    expect(
      definition.function.description.startsWith(
        'Message a Forge chat: start a new one on any configured model (`list_agent_targets`), or talk to one already open.',
      ),
    ).toBe(true);
    const properties = definition.function.parameters.properties as Record<
      string,
      { description: string; enum?: string[] }
    >;
    expect(properties.action.enum).toEqual(['list', 'send', 'view', 'new', 'steer']);
    expect(properties.action.description).toContain('list | send | view | new | steer');
    expect(properties.clanker.description).toBe(
      'false opens the new chat with Clanker off; it can never be turned on here',
    );
  });

  it('raises the keyed card through the tool own approval gate', async () => {
    const { tool } = rig();
    const metadata = await tool.approval?.(
      { action: 'new', message: 'Review this.', model: 'worker' },
      { conversationId: 'sender' },
    );
    expect(metadata?.approvalKey).toBe('delegate:worker');
    // The same call on this chat own model asks nothing at all.
    expect(
      await tool.approval?.(
        { action: 'new', message: 'Review this.', model: 'primary' },
        { conversationId: 'sender' },
      ),
    ).toBeUndefined();
  });
});
