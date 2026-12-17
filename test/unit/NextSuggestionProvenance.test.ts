import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ForgeConfig, ModelConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { UserPromptOptions } from '../../src/sidebar/transcriptMutations';
import { nextSuggestionEligible } from '../../src/sidebar/turn/nextSuggestionEligibility';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import {
  runLocalProviderTurn,
  type ProviderTurnContext,
} from '../../src/sidebar/turn/ProviderTurn';
import { runCloudProviderTurn } from '../../src/sidebar/turn/cloudProviderTurn';
import { createSidebarPromptRouter } from '../../src/sidebar/backgroundExitNotice';
import { createWebviewSendAction } from '../../src/sidebar/turnMirrorWiring';
import { routeWebviewMessage, type WebviewActions } from '../../src/sidebar/webviewMessageRouter';
import { groupTellBatches } from '../../src/sidebar/undeliveredTells';
import { injectTurnContext, NEXT_SUGGESTION_RULE } from '../../src/sidebar/turn/turnContext';
import { snapshotTurnPromptHead } from '../../src/sidebar/turn/turnPromptSnapshot';
import { makeRunModelTurn, type TurnServices } from '../../src/sidebar/turn/turnServices';
import { buildTurnStreamHandlers } from '../../src/sidebar/turn/turnStreamHandlers';
vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    showWarningMessage: vi.fn(),
  },
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
}));
vi.mock('../../src/llm/CloudRequestResolver', () => ({
  resolveCloudRequestTarget: async () => ({ baseUrl: 'http://localhost:0', apiKey: 'test' }),
}));
const dispose: (() => void)[] = [];
afterEach(() => {
  for (const stop of dispose.splice(0)) stop();
});
const sender = { kind: 'codex' as const, sessionId: 'session', title: 'Agent' };
const cases: [string, UserPromptOptions | undefined, boolean, boolean][] = [
  ['owner', { ownerAuthored: true }, true, false],
  ['owner in Clanker chat', { ownerAuthored: true }, true, false],
  ['unknown', undefined, false, false],
  ['chat origin without sender', { ownerAuthored: true, origin: { kind: 'chat' } }, false, false],
  ['CLI sender', { ownerAuthored: true, sender }, false, false],
  ['internal', { ownerAuthored: true, internal: true }, false, false],
  ['remote', { ownerAuthored: true, remoteOrigin: true }, false, false],
  ['worker', { ownerAuthored: true, origin: { kind: 'worker-wake', workerId: 'w' } }, false, false],
  ['unattended job', { ownerAuthored: true }, false, true],
];

describe('explicit pre-commit suggestion provenance', () => {
  it('publishes the frozen Done protocol only on a non-aborted successful stop', () => {
    const postC = vi.fn();
    const ctrl = new AbortController();
    const handlers = buildTurnStreamHandlers({
      ctx: {} as never,
      conv: { id: 'c' } as never,
      model: { name: 'm' },
      postC,
      ctrl,
      outputBudget: {} as never,
    });
    handlers.onDone?.('stop', 'run tests');
    expect(postC).toHaveBeenLastCalledWith({
      type: 'done',
      finishReason: 'stop',
      nextSuggestion: 'run tests',
    });
    handlers.onDone?.('length', 'stale');
    expect(postC).toHaveBeenLastCalledWith({ type: 'done', finishReason: 'length' });
    ctrl.abort();
    handlers.onDone?.('stop', 'stale');
    expect(postC).toHaveBeenLastCalledWith({ type: 'done', finishReason: 'cancelled' });
  });
  it.each(cases)(
    '%s resolves before native prompt commit',
    async (_label, options, expected, unattended) => {
      await providerCase(false, options, expected, unattended);
    },
  );
  it.each(cases)(
    '%s resolves before cloud prompt commit',
    async (_label, options, expected, unattended) => {
      await providerCase(true, options, expected, unattended);
    },
  );
  async function providerCase(
    cloud: boolean,
    options: UserPromptOptions | undefined,
    expected: boolean,
    unattended: boolean,
  ) {
    if (unattended) {
      const marker = unattendedConversations.mark('c', { jobId: 'j', jobName: 'Job' });
      dispose.push(() => marker.dispose());
    }
    const config = { prompt_suggestions: true } as ForgeConfig;
    const model: ModelConfig = { name: 'm', provider: cloud ? 'openai' : 'llama.cpp' };
    const conv = {
      id: 'c',
      title: 'chat',
      messages: [],
      updatedAt: 0,
      clanker: true,
    } as unknown as ConversationRuntime;
    const run = vi.fn<TurnServices['runModelTurn']>(async () => ({
      finalText: 'done',
      finishReason: 'stop',
      rounds: 1,
      repeatedCall: false,
      hitRoundCap: false,
    }));
    const commit = vi.fn(() => {
      config.prompt_suggestions = false;
    });
    const ctx = {
      getConfig: () => config,
      pool: {
        acquireForTurn: async () => ({
          backend: { baseUrl: () => 'http://localhost:0' },
          release: async () => undefined,
        }),
      },
      lifecycle: {
        setBackend: vi.fn(),
        settle: vi.fn(),
        clearStreaming: vi.fn(),
        clearBackend: vi.fn(),
        markStreaming: vi.fn(),
        incompleteReason: () => undefined,
      },
      checkpoints: { beginTurn: () => ({}), commitTurn: vi.fn(), depth: () => 0 },
      events: {},
      emitAgentProgress: vi.fn(),
      commitUserPrompt: commit,
      runModelTurn: run,
    } as unknown as ProviderTurnContext;
    const request = {
      conv,
      model,
      text: 'owner asks',
      attachments: undefined,
      ...(options ? { promptOptions: options } : {}),
      activeFile: undefined,
      ctrl: new AbortController(),
      postC: vi.fn(),
    };
    const result = await (cloud
      ? runCloudProviderTurn(ctx, request)
      : runLocalProviderTurn(ctx, request));
    expect(result.kind).toBe('completed');
    expect(commit).toHaveBeenCalledOnce();
    // The request object is the only argument now; `nextSuggestion` sits on it.
    expect(run.mock.calls[0]?.[0]?.nextSuggestion).toBe(expected);
  }
  it('flag off and CLI provider always win', () => {
    expect(nextSuggestionEligible(false, { name: 'm' }, 'c', { ownerAuthored: true })).toBe(false);
    expect(
      nextSuggestionEligible(true, { name: 'm', provider: 'cli' }, 'c', { ownerAuthored: true }),
    ).toBe(false);
  });
  it('carries the frozen eligibility through the real adapter and prompt snapshot', async () => {
    const conv = {
      id: 'c',
      messages: [{ role: 'user', content: 'request' }],
    } as unknown as ConversationRuntime;
    const run = vi.fn(async (_services, request) => {
      const snapshot = snapshotTurnPromptHead(
        {},
        request.conv,
        undefined,
        false,
        request.nextSuggestion,
      );
      expect(snapshot.turnContext.nextSuggestion).toBe(true);
      expect(request.conv.messages[0].turnContext).toContain(NEXT_SUGGESTION_RULE);
      return {
        finalText: 'done',
        finishReason: 'stop',
        rounds: 1,
        repeatedCall: false,
        hitRoundCap: false,
      };
    });
    await makeRunModelTurn(
      () => ({}) as TurnServices,
      run,
    )({
      resolveBaseUrl: async () => 'http://localhost:0',
      conv,
      model: { name: 'm' },
      activeFile: undefined,
      ctrl: new AbortController(),
      postC: vi.fn(),
      apiKey: undefined,
      checkpoint: {} as never,
      withQuestionWait: undefined,
      getApiKey: undefined,
      nextSuggestion: true,
    });
    expect(run).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    'trusted webview send preserves provenance through the real router (reserved=%s)',
    (reserved) => {
      const send = vi.fn();
      const tell = vi.fn();
      const router = createSidebarPromptRouter({
        activeId: () => 'c',
        isReserved: () => reserved,
        addTell: tell,
        removeTell: () => false,
        markSendNow: () => false,
        isStreaming: () => reserved,
        interruptForSteering: async () => {},
        send,
        isOpen: () => true,
      });
      dispose.push(() => router.dispose());
      const actions = {
        send: createWebviewSendAction(vi.fn(), () => 'c', router.route),
      } as unknown as WebviewActions;
      routeWebviewMessage(actions, {
        type: 'send',
        text: 'owner asks',
        conversationId: 'c',
        tellId: 'tell',
        createdAt: 12,
      });
      if (reserved)
        expect(tell).toHaveBeenCalledExactlyOnceWith({
          conversationId: 'c',
          text: 'owner asks',
          internal: false,
          tellId: 'tell',
          createdAt: 12,
          origin: undefined,
          ownerAuthored: true,
        });
      else
        expect(send).toHaveBeenCalledExactlyOnceWith({
          text: 'owner asks',
          attachments: undefined,
          conversationId: 'c',
          echoPrompt: false,
          internal: false,
          createdAt: 12,
          onAdmitted: undefined,
          origin: undefined,
          ownerAuthored: true,
        });
    },
  );
  it('does not mix an owner tell with an unclassified tell', () => {
    const groups = groupTellBatches([
      { id: 'a', text: 'owner', ownerAuthored: true },
      { id: 'b', text: 'unknown' },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].ownerAuthored).toBe(true);
    expect(groups[1].ownerAuthored).toBeUndefined();
  });
  it('pins the exact rule only in Layer C while the system head stays byte-identical', () => {
    expect(NEXT_SUGGESTION_RULE).toBe(
      'End every reply that finishes your turn (no tool call in it) with one last line <next>…</next> — placed after any footer or "Detail for the record:" block, with nothing after it: the message the user will most likely send next, at most 12 words, written as the user talking to you, never as your question to them. If your reply ends by asking or offering something, the line is their answer, e.g. <next>yes, launch the trimmed 15</next>. Leave it out only when the user said they are done.',
    );
    const input = [
      { role: 'system' as const, content: 'stable system' },
      { role: 'user' as const, content: 'request' },
    ];
    const owner = injectTurnContext(input, { currentDate: '2026-11-29', nextSuggestion: true });
    const bus = injectTurnContext(input, { currentDate: '2026-11-29' });
    expect(owner[0]).toEqual(bus[0]);
    expect(owner[0].content).not.toContain('<next>');
    expect(owner[1].content).toContain(NEXT_SUGGESTION_RULE);
    expect(bus[1].content).not.toContain(NEXT_SUGGESTION_RULE);
  });
});
