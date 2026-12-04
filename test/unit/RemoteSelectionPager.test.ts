import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySecrets } from '../support/memorySecrets';
import type * as vscode from 'vscode';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAuth } from '../../src/remote/RemoteAuth';
import { handleRemoteCommand } from '../../src/remote/RemoteCommandHandler';
import { RemoteController } from '../../src/remote/RemoteController';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import {
  handleRemoteSelectionAction,
  sendConversationSelection,
  sendModelSelection,
  type RemoteSelectionContext,
} from '../../src/remote/RemoteSelectionPager';
import { resolveModelSelection } from '../../src/remote/remoteCommandSelectors';
import { generateTotp } from '../../src/remote/RemoteTotp';
import type { RemoteControllerOptions } from '../../src/remote/remoteControllerOptions';
import type { RemoteInboundEvent } from '../../src/remote/types';
import { testRemoteControllerOptions } from '../support/remoteControllerOptions';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function requestStore(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-selection-test-'));
  tempDirs.push(directory);
  const result = new RemoteRequestStore(path.join(directory, 'state.json'));
  await result.load();
  return result;
}

function textEvent(text: string): Extract<RemoteInboundEvent, { kind: 'text' }> {
  return {
    channel: 'fake',
    kind: 'text',
    providerMessageId: `message-${text}`,
    senderId: 'owner',
    chatId: 'chat',
    chatType: 'private',
    receivedAt: 1,
    text,
  };
}

function selectionEvent(
  token: string,
  overrides: Partial<Extract<RemoteInboundEvent, { kind: 'selection' }>> = {},
): Extract<RemoteInboundEvent, { kind: 'selection' }> {
  return {
    channel: 'fake',
    kind: 'selection',
    providerMessageId: 'selection-action',
    senderId: 'owner',
    chatId: 'chat',
    chatType: 'private',
    receivedAt: 2,
    selectionKind: 'conversations',
    selectionToken: token,
    action: 'show',
    page: 1,
    messageId: '42',
    ...overrides,
  };
}

function hostWithConversations(count: number): ForgeHostFacade {
  const conversations = Array.from({ length: count }, (_, index) => ({
    id: `conversation-${index + 1}`,
    title: `Conversation ${index + 1}`,
    activeModel: `model-${(index % 3) + 1}`,
    archived: index === count - 1,
    updatedAt: count - index,
  }));
  return {
    status: () => ({
      conversations,
      requestChains: [],
      streamingConversationIds: [],
      pendingApproval: undefined,
    }),
    addApprovalSink: () => ({ dispose: () => undefined }),
    addQuestionSink: () => ({ dispose: () => undefined }),
  } as unknown as ForgeHostFacade;
}

/** One context object serves both roles here: the pager's selection context and
 *  the full `RemoteCommandContext` a `/select` is dispatched through, so its
 *  `host` stays the whole facade rather than the pager's `HostActivity` slice. */
function context(
  channel: FakeRemoteChannel,
  store: RemoteRequestStore,
  conversationCount: number,
  modelCount = 0,
): RemoteSelectionContext & { host: ForgeHostFacade } {
  return {
    channel,
    store,
    host: hostWithConversations(conversationCount),
    workspaceId: 'workspace',
    signal: new AbortController().signal,
    modelEntries: Array.from({ length: modelCount }, (_, index) => ({
      name: `model-${index + 1}`,
      group: 'Local — llama.cpp' as const,
    })),
    workspaceAliases: {},
  };
}

describe('remote selection pagination', () => {
  it('pages conversations in tens, preserves absolute selection, and closes', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = context(channel, store, 23);

    await expect(sendConversationSelection(textEvent('/list'), ctx)).resolves.toEqual({
      kind: 'handled',
    });
    const first = channel.selectionPageSends[0]!;
    expect(first.text).toContain('Chats · 1–10 of 23');
    expect(first.text).toContain('10. Conversation 10');
    expect(first.text).not.toContain('11. Conversation 11');
    expect(first.controls).toMatchObject({
      kind: 'conversations',
      page: 0,
      pageCount: 3,
    });
    expect(first.controls.token).toMatch(/^[A-Za-z0-9_-]{12}$/);

    const stored = store.selection('fake', 'chat', 'conversations', first.controls.token);
    expect(stored?.values).toHaveLength(23);
    expect(stored?.values[16]).toBe('conversation-17');

    await expect(
      handleRemoteSelectionAction(selectionEvent(first.controls.token), ctx, 'show-page-two'),
    ).resolves.toEqual({ kind: 'handled' });
    const second = channel.selectionEdits[0]!;
    expect(second.messageId).toBe('42');
    expect(second.text).toContain('Chats · 11–20 of 23');
    expect(second.text).toContain('11. Conversation 11');
    expect(second.text).not.toContain('21. Conversation 21');

    const restoreConversation = vi.fn(async (id: string) => ({
      id,
      title: 'Restored',
      activeModel: 'model-1',
      archived: false,
    }));
    (
      ctx.host as unknown as { restoreConversation: typeof restoreConversation }
    ).restoreConversation = restoreConversation;
    await handleRemoteCommand(
      textEvent('/select 17'),
      {
        ...ctx,
        workspaceId: 'workspace',
        inactivityTimeoutMinutes: 30,
        rateLimitPerMinute: 30,
      },
      'resume-seventeen',
    );
    expect(restoreConversation).toHaveBeenCalledWith('conversation-17', { activate: false });

    await handleRemoteCommand(
      textEvent('/resume 17'),
      {
        ...ctx,
        workspaceId: 'workspace',
        inactivityTimeoutMinutes: 30,
        rateLimitPerMinute: 30,
      },
      'resume-seventeen-legacy-alias',
    );
    expect(restoreConversation).toHaveBeenCalledTimes(2);

    await expect(
      handleRemoteSelectionAction(
        selectionEvent(first.controls.token, {
          providerMessageId: 'close-action',
          action: 'close',
          page: undefined,
        }),
        ctx,
        'close-list',
      ),
    ).resolves.toEqual({ kind: 'handled' });
    expect(channel.selectionCloses).toEqual([{ chatId: 'chat', messageId: '42' }]);
    expect(store.selection('fake', 'chat', 'conversations', first.controls.token)).toBeUndefined();
  });

  it('closes a list whose selection is gone, so no keyboard is ever stranded', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = context(channel, store, 3, 12);

    await sendModelSelection(textEvent('/models'), ctx);
    const first = channel.selectionPageSends[0]!;

    // A second /models supersedes the first list, which is exactly the state a
    // stale keyboard is in. Its Close button must still dismiss the message.
    await sendModelSelection(textEvent('/models'), ctx);
    expect(store.selection('fake', 'chat', 'models', first.controls.token)).toBeUndefined();

    await expect(
      handleRemoteSelectionAction(
        selectionEvent(first.controls.token, {
          providerMessageId: 'close-stale',
          action: 'close',
          page: undefined,
        }),
        ctx,
        'close-stale-list',
      ),
    ).resolves.toEqual({ kind: 'handled' });
    expect(channel.selectionCloses).toEqual([{ chatId: 'chat', messageId: '42' }]);

    // Paging a superseded list is still refused: it has no values to render.
    await expect(
      handleRemoteSelectionAction(
        selectionEvent(first.controls.token, { providerMessageId: 'page-stale' }),
        ctx,
        'page-stale-list',
      ),
    ).resolves.toMatchObject({ kind: 'rejected' });
  });

  it('continues the bound conversation on bare /resume and lists bare /model', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const resumeCurrent = vi.fn(async () => ({ kind: 'handled' as const }));
    const ctx = {
      ...context(channel, store, 3, 2),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      resumeCurrent,
    };

    await expect(handleRemoteCommand(textEvent('/resume'), ctx, 'bare-resume')).resolves.toEqual({
      kind: 'handled',
    });
    expect(resumeCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/resume' }),
      'bare-resume',
    );
    expect(channel.selectionPageSends).toHaveLength(0);

    await expect(handleRemoteCommand(textEvent('/model'), ctx, 'bare-model')).resolves.toEqual({
      kind: 'handled',
    });
    expect(channel.selectionPageSends[0]!.controls).toMatchObject({ kind: 'models' });

    await expect(handleRemoteCommand(textEvent('/select'), ctx, 'bare-select')).resolves.toEqual({
      kind: 'rejected',
      reason: 'usage: /chat <number-or-name>; /chats lists and numbers them',
    });
  });

  it('rejects an unrestorable /chat instead of asking the transport to retry', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = {
      ...context(channel, store, 3, 2),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };
    (ctx.host as unknown as { restoreConversation: () => Promise<never> }).restoreConversation =
      async () => {
        throw new Error('Forge: maximum open conversations reached.');
      };

    // A throw here used to escape as `retry`, which the Telegram poll loop
    // answers by redelivering the same update without advancing its offset.
    await expect(handleRemoteCommand(textEvent('/chat 1'), ctx, 'chat-cap')).resolves.toEqual({
      kind: 'rejected',
      reason: 'Forge: maximum open conversations reached.',
    });
  });

  it('resolves a numbered /chat from the current list without requiring /chats first', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const restoreConversation = vi.fn(async (id: string) => ({
      id,
      title: 'Restored',
      activeModel: 'model-1',
      archived: false,
    }));
    const ctx = {
      ...context(channel, store, 3),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };
    (
      ctx.host as unknown as { restoreConversation: typeof restoreConversation }
    ).restoreConversation = restoreConversation;

    await expect(
      handleRemoteCommand(textEvent('/chat 2'), ctx, 'chat-without-list'),
    ).resolves.toEqual({
      kind: 'handled',
    });
    expect(restoreConversation).toHaveBeenCalledWith('conversation-2', { activate: false });
  });

  it('resolves /chat by conversation title, which is what /chats shows', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const restoreConversation = vi.fn(async (id: string) => ({
      id,
      title: 'Conversation 2',
      activeModel: 'model-1',
      archived: false,
    }));
    const ctx = {
      ...context(channel, store, 3),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };
    (
      ctx.host as unknown as { restoreConversation: typeof restoreConversation }
    ).restoreConversation = restoreConversation;

    // The list numbers conversations but displays names, so a name is the
    // obvious thing to type; it used to be passed through as a literal id.
    await expect(
      handleRemoteCommand(textEvent('/chat conversation 2'), ctx, 'chat-by-title'),
    ).resolves.toEqual({ kind: 'handled' });
    expect(restoreConversation).toHaveBeenCalledWith('conversation-2', { activate: false });
  });

  it('names /chats when a /chat title matches nothing', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = {
      ...context(channel, store, 3),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };
    (ctx.host as unknown as { restoreConversation: () => Promise<never> }).restoreConversation =
      async () => {
        throw new Error('Forge: conversation could not be restored.');
      };

    await expect(handleRemoteCommand(textEvent('/chat d'), ctx, 'chat-miss')).resolves.toEqual({
      kind: 'rejected',
      reason: 'no conversation matches “d”; run /chats, then /chat <number>',
    });
  });

  it('reports and sets the remote rate limit', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const setRateLimit = vi.fn(async () => undefined);
    const ctx = {
      ...context(channel, store, 3, 2),
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      setRateLimit,
    };

    await expect(handleRemoteCommand(textEvent('/ratelimit'), ctx, 'rl-read')).resolves.toEqual({
      kind: 'handled',
    });
    expect(channel.sent.at(-1)?.text).toContain('30 messages per minute');

    await expect(handleRemoteCommand(textEvent('/ratelimit 90'), ctx, 'rl-set')).resolves.toEqual({
      kind: 'handled',
    });
    expect(setRateLimit).toHaveBeenCalledWith(90);

    await expect(handleRemoteCommand(textEvent('/ratelimit off'), ctx, 'rl-off')).resolves.toEqual({
      kind: 'handled',
    });
    expect(setRateLimit).toHaveBeenCalledWith(600);

    await expect(handleRemoteCommand(textEvent('/ratelimit 9000'), ctx, 'rl-bad')).resolves.toEqual(
      { kind: 'rejected', reason: 'usage: /ratelimit <1-600|off>' },
    );
  });

  it('applies the same paging to models and supports explicit page commands', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = context(channel, store, 0, 25);

    await expect(sendModelSelection(textEvent('/models 2'), ctx, '2')).resolves.toEqual({
      kind: 'handled',
    });
    const page = channel.selectionPageSends[0]!;
    expect(page.text).toContain('Models · 11–20 of 25');
    expect(page.text).toContain('11. model-19');
    expect(page.text).not.toContain('21. model-3');
    expect(store.selection('fake', 'chat', 'models')?.values[16]).toBe('model-24');

    await store.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'conversation-1',
    });
    const setConversationModel = vi.fn(async () => undefined);
    (
      ctx.host as unknown as { setConversationModel: typeof setConversationModel }
    ).setConversationModel = setConversationModel;
    await handleRemoteCommand(
      textEvent('/model 17'),
      {
        ...ctx,
        workspaceId: 'workspace',
        inactivityTimeoutMinutes: 30,
        rateLimitPerMinute: 30,
      },
      'model-seventeen',
    );
    expect(setConversationModel).toHaveBeenCalledWith('conversation-1', 'model-24');

    // Page 4 does not exist, but model 4 does -- and the number was read off
    // the same list, so the answer names the command that means what was typed
    // rather than a page range the person was not thinking in.
    await expect(sendModelSelection(textEvent('/models 4'), ctx, '4')).resolves.toEqual({
      kind: 'rejected',
      reason:
        '/models takes a page number (1-3), not a model number. For model 4 (model-12), use /model 4.',
    });
    // Past the end of the list too: nothing to point at, so the range stands.
    await expect(sendModelSelection(textEvent('/models 99'), ctx, '99')).resolves.toEqual({
      kind: 'rejected',
      reason: 'usage: /models <page 1-3>',
    });
    expect(channel.selectionPageSends).toHaveLength(1);
  });

  it('resolves /model <n> off the canonical list without a prior /models', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [
        { name: 'small-local', group: 'Local — llama.cpp' },
        { name: 'big-local', group: 'Local — llama.cpp' },
        { name: 'cloud-model', group: 'Ollama Cloud' },
      ],
    };
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'conversation-1',
    });
    const setConversationModel = vi.fn(async () => undefined);
    (
      ctx.host as unknown as { setConversationModel: typeof setConversationModel }
    ).setConversationModel = setConversationModel;
    const handlerCtx = {
      ...ctx,
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };

    // No /models was run in this chat, so there is no pager to resolve off. The
    // number must fall back to the same order /models displays: the Local group
    // first (big-local, then small-local), then Ollama Cloud.
    //   1. big-local   2. small-local   3. cloud-model
    await handleRemoteCommand(textEvent('/model 3'), handlerCtx, 'model-three');
    expect(setConversationModel).toHaveBeenCalledWith('conversation-1', 'cloud-model');

    // A number past the end of the list still cannot be a model, so it is
    // rejected rather than silently pinned to the wrong entry.
    await expect(
      handleRemoteCommand(textEvent('/model 4'), handlerCtx, 'model-four'),
    ).resolves.toEqual({ kind: 'rejected', reason: 'model is unavailable; use /models' });
  });

  it('uses a second profile choice before pinning a numbered model', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [{ name: 'qwen', group: 'Local — llama.cpp', profiles: ['main', 'audit'] }],
    };
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'conversation-1',
    });
    const setConversationModel = vi.fn(async () => undefined);
    (
      ctx.host as unknown as { setConversationModel: typeof setConversationModel }
    ).setConversationModel = setConversationModel;
    const handlerCtx = {
      ...ctx,
      workspaceId: 'workspace',
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
    };

    await expect(
      handleRemoteCommand(textEvent('/model 1'), handlerCtx, 'profile-step-one'),
    ).resolves.toEqual({ kind: 'handled' });
    expect(setConversationModel).not.toHaveBeenCalled();
    expect(channel.selectionChoiceSends[0]?.choices.map((choice) => choice.label)).toEqual([
      '@main',
      '@audit',
    ]);

    const profileChoices = channel.selectionChoiceSends[0]!;
    await expect(
      handleRemoteSelectionAction(
        selectionEvent(profileChoices.controls.token, {
          selectionKind: 'models',
          action: 'select',
          page: undefined,
          choice: 1,
          messageId: '42',
        }),
        ctx,
        'profile-step-two',
      ),
    ).resolves.toEqual({ kind: 'handled' });
    expect(setConversationModel).toHaveBeenCalledWith('conversation-1', 'qwen@audit');
    expect(channel.selectionCloses).toEqual([{ chatId: 'chat', messageId: '42' }]);
    expect(channel.sent.at(-1)?.text).toBe('Forge: pinned qwen@audit to this chat.');
  });

  it('matches the sidebar group order and sorts names within each group', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [
        { name: 'zeta-openai', group: 'OpenAI' },
        { name: 'zeta-local', group: 'Local — llama.cpp' },
        { name: 'alpha-openai', group: 'OpenAI' },
        { name: 'alpha-local', group: 'Local — llama.cpp' },
        { name: 'qwen-cloud', group: 'Ollama Cloud' },
      ],
    };

    await expect(sendModelSelection(textEvent('/models'), ctx)).resolves.toEqual({
      kind: 'handled',
    });

    const page = channel.selectionPageSends[0]!;
    expect(page.text.indexOf('Local — llama.cpp')).toBeLessThan(page.text.indexOf('Ollama Cloud'));
    expect(page.text.indexOf('Ollama Cloud')).toBeLessThan(page.text.indexOf('OpenAI'));
    // A blank line before every group but the first, and no markup: this
    // channel declares no HTML support, so the page stays literal text.
    expect(page.text).toContain(
      'Local — llama.cpp\n1. alpha-local\n2. zeta-local\n\nOllama Cloud\n3. qwen-cloud\n\nOpenAI\n4. alpha-openai\n5. zeta-openai',
    );
    expect(page.parseMode).toBeUndefined();
    expect(store.selection('fake', 'chat', 'models')?.values).toEqual([
      'alpha-local',
      'zeta-local',
      'qwen-cloud',
      'alpha-openai',
      'zeta-openai',
    ]);
  });

  it('prints display_name labels, sorts by them, and keeps the real names as selection values', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [
        { name: 'aaa-q6-long-id', displayName: 'Qwen quality', group: 'Local — llama.cpp' },
        { name: 'zzz-q4-long-id', displayName: 'Qwen fast', group: 'Local — llama.cpp' },
        { name: 'plain-model', group: 'Local — llama.cpp' },
      ],
    };

    await sendModelSelection(textEvent('/models'), ctx);

    expect(channel.selectionPageSends[0]!.text).toContain(
      'Local — llama.cpp\n1. plain-model\n2. Qwen fast\n3. Qwen quality',
    );
    expect(store.selection('fake', 'chat', 'models')?.values).toEqual([
      'plain-model',
      'zzz-q4-long-id',
      'aaa-q6-long-id',
    ]);
  });

  it('lists request profiles as selectable model variants', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [{ name: 'qwen', group: 'Local — llama.cpp', profiles: ['audit'] }],
    };

    await expect(sendModelSelection(textEvent('/models'), ctx)).resolves.toEqual({
      kind: 'handled',
    });
    expect(store.selection('fake', 'chat', 'models')?.values).toEqual(['qwen']);
    expect(channel.selectionPageSends[0]?.text).toContain('1. qwen · @audit');
    expect(resolveModelSelection(ctx, textEvent('/model qwen@audit'), 'qwen@audit')).toBe(
      'qwen@audit',
    );
  });

  it('keeps the Telegram selection state under the 100-value schema cap', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: Array.from({ length: 100 }, (_, index) => ({
        name: `model-${index + 1}`,
        group: 'Local — llama.cpp' as const,
        profiles: ['audit', 'main', 'worker'],
      })),
    };

    await expect(sendModelSelection(textEvent('/models'), ctx)).resolves.toEqual({
      kind: 'handled',
    });
    expect(store.selection('fake', 'chat', 'models')?.values).toHaveLength(100);
  });

  it('bolds group headings on an HTML transport without trusting a model name', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    channel.declareHtmlSupport();
    const ctx: RemoteSelectionContext & { host: ForgeHostFacade } = {
      ...context(channel, store, 0),
      modelEntries: [
        { name: 'alpha-local', group: 'Local — llama.cpp' },
        // A name is content, never markup. Left unescaped, the angle brackets
        // would swallow the rest of the page and Telegram would reject the send.
        { name: 'a<b>&c', group: 'OpenAI' },
      ],
    };

    await expect(sendModelSelection(textEvent('/models'), ctx)).resolves.toEqual({
      kind: 'handled',
    });

    const page = channel.selectionPageSends[0]!;
    expect(page.parseMode).toBe('HTML');
    expect(page.text).toContain('<b>Local — llama.cpp</b>');
    expect(page.text).toContain('<b>OpenAI</b>');
    expect(page.text).toContain('<b>2.</b> a&lt;b&gt;&amp;c');
    expect(page.text).toContain('<i>Tap a number to switch</i>');
  });

  it('keeps picker hints readable on transports without Telegram buttons', async () => {
    const store = await requestStore();

    // A keyboard transport (Telegram) pages with the inline buttons, so the
    // footer must not also name a page command — it is dead weight there.
    const channel = new FakeRemoteChannel();
    const ctx = context(channel, store, 0, 25);
    await expect(sendModelSelection(textEvent('/models'), ctx)).resolves.toEqual({
      kind: 'handled',
    });
    expect(channel.selectionPageSends[0]!.text).not.toContain('Page fallback');

    // A plain-text transport has no keyboard, so the footer names the typed
    // selection command and does not show Telegram-specific markup.
    const sent: string[] = [];
    const plain = {
      name: 'fake' as const,
      onEvent: () => ({ dispose: () => undefined }),
      send: async (_chatId: string, text: string) => {
        sent.push(text);
      },
    } as unknown as FakeRemoteChannel;
    const plainCtx = context(plain, store, 0, 25);
    await expect(sendModelSelection(textEvent('/models'), plainCtx)).resolves.toEqual({
      kind: 'handled',
    });
    expect(sent[0]).toContain('Use /model <number>.');
  });

  it('gives each conversation its own block, and bolds the title on an HTML transport', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    channel.declareHtmlSupport();
    const ctx = context(channel, store, 3);

    await expect(sendConversationSelection(textEvent('/list'), ctx)).resolves.toEqual({
      kind: 'handled',
    });

    const page = channel.selectionPageSends[0]!;
    expect(page.parseMode).toBe('HTML');
    // The title owns its line and the model/date metadata sits under it; a
    // blank line separates one conversation from the next.
    expect(page.text).toContain('<b>1.</b> Conversation 1\nmodel-1 ·');
    expect(page.text).toMatch(/\n\n<b>2\.<\/b> Conversation 2\nmodel-2 ·/u);
  });

  it('names the workspace in a button picker, with an unknown label when unavailable', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    channel.declareHtmlSupport();

    // With a workspace name, the page says where the conversations live — the
    // name helps confirm a switch without a second command.
    const withName = { ...context(channel, store, 3), currentWorkspaceName: 'Forge' };
    await expect(sendConversationSelection(textEvent('/chats'), withName)).resolves.toEqual({
      kind: 'handled',
    });
    expect(channel.selectionPageSends[0]!.text).toContain(
      'Workspace: Forge · tap a number to open',
    );

    // The button footer states the field that is unavailable rather than
    // hiding the picker affordance.
    const withoutName = context(channel, store, 3);
    await expect(sendConversationSelection(textEvent('/chats'), withoutName)).resolves.toEqual({
      kind: 'handled',
    });
    expect(channel.selectionPageSends[1]!.text).toContain(
      'Workspace: unknown · tap a number to open',
    );
  });

  it('rejects stale tokens and out-of-range callback pages', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const ctx = context(channel, store, 12);
    await sendConversationSelection(textEvent('/list'), ctx);
    const token = channel.selectionPageSends[0]!.controls.token;

    await expect(
      handleRemoteSelectionAction(selectionEvent('abcdefghijkl'), ctx, 'stale'),
    ).resolves.toMatchObject({ kind: 'rejected', reason: expect.stringContaining('expired') });
    await expect(
      handleRemoteSelectionAction(selectionEvent(token, { page: 2 }), ctx, 'out-of-range'),
    ).resolves.toEqual({ kind: 'rejected', reason: 'selection page is out of range' });
    expect(channel.selectionEdits).toHaveLength(0);
  });

  it('routes navigation through paired-owner authorization', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const secret = await auth.createTotpEnrollmentSecret('fake');
    const now = Date.now();
    const code = generateTotp(secret, now).code;
    await auth.confirmTotpEnrollment('fake', secret, code, now);
    const controller = new RemoteController(
      channel,
      store,
      auth,
      hostWithConversations(1),
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 4_000,
        rateLimitPerMinute: 30,
        modelEntries: Array.from({ length: 12 }, (_, index) => ({
          name: `model-${index + 1}`,
          group: 'Local — llama.cpp' as const,
        })),
        attachmentsEnabled: false,
        acceptPdfAttachments: true,
        workspaceAliases: {},
      }),
    );
    await controller.start();
    try {
      await expect(channel.emit(textEvent('/models'))).resolves.toEqual({ kind: 'handled' });
      expect(channel.selectionPageSends).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain('authentication required');
      await expect(
        channel.emit({ ...textEvent(code), providerMessageId: 'authenticate' }),
      ).resolves.toEqual({ kind: 'handled' });
      await expect(
        channel.emit({ ...textEvent('/models'), providerMessageId: 'models-after-auth' }),
      ).resolves.toEqual({ kind: 'handled' });
      const token = channel.selectionPageSends[0]!.controls.token;
      await expect(
        channel.emit(
          selectionEvent(token, {
            senderId: 'intruder',
            selectionKind: 'models',
          }),
        ),
      ).resolves.toEqual({ kind: 'rejected', reason: 'sender is not paired', ephemeral: true });
      await expect(
        channel.emit(
          selectionEvent(token, {
            selectionKind: 'models',
          }),
        ),
      ).resolves.toEqual({ kind: 'handled' });
      expect(channel.selectionEdits[0]?.text).toContain('Models · 11–12 of 12');
    } finally {
      await controller.stop();
    }
  });

  // RemoteRuntime computes currentWorkspaceAlias and RemoteCommandHandler reads
  // it, but the controller passed it only to the selection context: the marker
  // and the "you are already here" guard were both dead until this ran.
  it('gives the command path the alias this window is actually in', async () => {
    const store = await requestStore();
    const channel = new FakeRemoteChannel();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const secret = await auth.createTotpEnrollmentSecret('fake');
    const code = generateTotp(secret, Date.now()).code;
    await auth.confirmTotpEnrollment('fake', secret, code, Date.now());
    const finishSwitch = vi.fn(async () => undefined);
    const switchWorkspace = vi.fn<NonNullable<RemoteControllerOptions['switchWorkspace']>>(
      async () => finishSwitch,
    );
    const controller = new RemoteController(
      channel,
      store,
      auth,
      hostWithConversations(1),
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 4_000,
        rateLimitPerMinute: 30,
        modelEntries: [],
        attachmentsEnabled: false,
        acceptPdfAttachments: true,
        workspaceAliases: { forge: 'Forge', qwen: 'Qwen Testing' },
        currentWorkspaceAlias: 'forge',
        switchWorkspace,
      }),
    );
    await controller.start();
    try {
      await channel.emit({ ...textEvent(code), providerMessageId: 'authenticate' });

      await expect(channel.emit(textEvent('/workspace list'))).resolves.toEqual({
        kind: 'handled',
      });
      expect(channel.selectionPageSends[0]?.text).toContain('1. forge — Forge · ● current');

      await expect(channel.emit(textEvent('/workspace 1'))).resolves.toEqual({
        kind: 'rejected',
        reason:
          'this chat is already in Forge; /chats lists the conversations here and /new starts one',
      });
      expect(switchWorkspace).not.toHaveBeenCalled();

      // Phase 2c: an idle switch is a question now, not an automatic `replace`.
      // The number still resolves to the alias the owner is actually reading —
      // which is what this test exists to prove — and the move happens when the
      // keyboard is answered, in the mode that was answered.
      await expect(channel.emit(textEvent('/workspace 2'))).resolves.toEqual({ kind: 'handled' });
      expect(switchWorkspace).not.toHaveBeenCalled();
      const keyboard = channel.selectionChoiceSends.at(-1)!;
      expect(keyboard.text).toContain('Qwen Testing');
      expect(keyboard.controls.kind).toBe('workspaces');
      await expect(
        channel.emit(
          selectionEvent(keyboard.controls.token, {
            providerMessageId: 'tap-replace',
            selectionKind: 'workspaces',
            action: 'select',
            page: undefined,
            choice: 0,
          }),
        ),
      ).resolves.toEqual({ kind: 'handled', afterHandled: finishSwitch });
      expect(switchWorkspace).toHaveBeenCalledWith('qwen', 'fake', 'chat', 'replace');
    } finally {
      await controller.stop();
    }
  });
});
