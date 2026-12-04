import { describe, expect, it, vi } from 'vitest';
import {
  agentDisplayName,
  agentKindSchema,
  agentSenderSchema,
  busSenderKindSchema,
  findBySession,
  get,
  link,
  parseAgentIdentity,
  rebuildIndex,
  unlink,
} from '../../src/agentMesh/links/chatAgentLinks';
import {
  deliverAgentReply,
  type AskAgentRuntime,
} from '../../src/agentMesh/links/liveSessionDelivery';
import { parseOptionalAgentSender } from '../../src/backend/agentSenderParsing';
import { dispatchAgentRelay } from '../../src/backend/agentRelayDispatch';
import { buildAgentRouteDeps } from '../../src/vscode/agentRouteDeps';
import { BusTurnWatch } from '../../src/agentMesh/bus/busTurnWatch';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import type { ForgeConfig } from '../../src/config/types';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

const ANTIGRAVITY_UUID = 'aa579f7d-5118-4e03-be95-4e53b37f3fb5';
const CLAUDE_UUID = '8e395649-705e-47f9-b499-03a36e908f51';

describe('antigravity bus sender identity', () => {
  it('accepts antigravity as both a bus sender and a first-class agent kind', () => {
    expect(busSenderKindSchema.safeParse('antigravity').success).toBe(true);
    expect(agentKindSchema.safeParse('antigravity').success).toBe(true);
    expect(agentDisplayName('antigravity')).toBe('Antigravity');

    expect(parseAgentIdentity('antigravity', ANTIGRAVITY_UUID)).toEqual({
      kind: 'antigravity',
      sessionId: ANTIGRAVITY_UUID,
    });
    expect(() => parseAgentIdentity('antigravity', 'not-a-uuid')).toThrow();

    expect(
      agentSenderSchema.safeParse({ kind: 'antigravity', sessionId: ANTIGRAVITY_UUID }).success,
    ).toBe(true);
    expect(agentSenderSchema.safeParse({ kind: 'antigravity', sessionId: 'bad-id' }).success).toBe(
      false,
    );

    expect(
      parseOptionalAgentSender(
        JSON.stringify({ kind: 'antigravity', sessionId: ANTIGRAVITY_UUID }),
      ),
    ).toEqual({ kind: 'antigravity', sessionId: ANTIGRAVITY_UUID });
  });

  it('links, looks up, and unlinks an antigravity session on a conversation', () => {
    const conv: ConversationRuntime = {
      id: 'chat-ag',
      title: 'Antigravity chat',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
    };
    rebuildIndex([]);
    const saved = link(conv, {
      kind: 'antigravity',
      sessionId: ANTIGRAVITY_UUID,
      cwd: '/workspace',
      title: 'Antigravity session aa579f7d',
      linkedAt: 100,
      lastUsedAt: 100,
      origin: 'first-inbound',
    });
    expect(get(conv, 'antigravity')).toEqual(saved);
    expect(findBySession(ANTIGRAVITY_UUID)).toBe('chat-ag');
    expect(unlink(conv, 'antigravity')).toEqual(saved);
    expect(get(conv, 'antigravity')).toBeUndefined();
    expect(findBySession(ANTIGRAVITY_UUID)).toBeUndefined();
  });

  it('lists antigravity links in who() output', () => {
    const facade = {
      status: () => ({
        conversations: [{ id: 'chat-ag', title: 'Phase 0B' }],
        streamingConversationIds: [],
      }),
      getAgentLink: (id: string, kind: string) =>
        id === 'chat-ag' && kind === 'antigravity'
          ? {
              kind: 'antigravity' as const,
              sessionId: ANTIGRAVITY_UUID,
              cwd: '/workspace',
              title: 'Antigravity session aa579f7d',
              linkedAt: 1,
              lastUsedAt: 1,
              origin: 'first-inbound' as const,
            }
          : undefined,
    } as unknown as ForgeHostFacade;

    const deps = buildAgentRouteDeps({
      getFacade: () => facade,
      getConfig: () => ({}) as ForgeConfig,
      workspaceRoot: '/workspace',
      inbox: {
        accept: vi.fn(),
        cancel: vi.fn(),
        release: vi.fn(),
        pendingFrom: vi.fn(() => 0),
        queuedTargetConversation: vi.fn(),
      },
      watch: new BusTurnWatch(),
      pendingReplies: new PendingAgentReplies('/tmp/unused'),
      askRuntime: {} as AskAgentRuntime,
      getRemoteRuntime: () => undefined,
      isFocused: () => true,
    });

    expect(deps.who?.()).toEqual([
      {
        session: 'antigravity · Antigravity session aa579f7d',
        attachment: 'linked',
        activity: 'idle',
        detail: 'Phase 0B',
      },
    ]);
  });

  it('dispatches antigravity as a send and steer relay target', async () => {
    const relayAgent = vi.fn(async () => ({
      ok: true as const,
      exchangeId: 'ex-1',
      deliveredTo: 'Antigravity link in chat chat-ag',
    }));
    const steer = vi.fn(async () => ({
      ok: true as const,
      exchangeId: 'ex-2',
      deliveredTo: 'Antigravity link in chat chat-ag',
    }));
    const sender = { kind: 'claude' as const, sessionId: CLAUDE_UUID };

    await expect(
      dispatchAgentRelay({
        deps: { relayAgent, steer },
        from: 'claude',
        to: 'antigravity',
        text: 'hello',
        isSteer: false,
        sender,
      }),
    ).resolves.toMatchObject({ ok: true, exchangeId: 'ex-1' });
    expect(relayAgent).toHaveBeenCalledWith(sender, 'antigravity', 'hello', undefined);

    await expect(
      dispatchAgentRelay({
        deps: { relayAgent, steer },
        from: 'claude',
        to: 'antigravity',
        text: 'steer hello',
        isSteer: true,
        sender,
      }),
    ).resolves.toMatchObject({ ok: true, exchangeId: 'ex-2' });
    expect(steer).toHaveBeenCalledWith(sender, 'antigravity', 'steer hello');
  });

  it('returns false from deliverAgentReply for antigravity when not live', async () => {
    const runtime: AskAgentRuntime = {
      openPanel: vi.fn(),
      isLive: vi.fn(async () => false),
      sendLive: vi.fn(),
      runHeadless: vi.fn(),
    };
    const delivered = await deliverAgentReply(
      runtime,
      'antigravity',
      {
        kind: 'antigravity',
        sessionId: ANTIGRAVITY_UUID,
        cwd: '/workspace',
        title: 'Antigravity session aa579f7d',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'first-inbound',
      },
      'reply text',
      new AbortController().signal,
    );
    expect(delivered).toBe(false);
    expect(runtime.isLive).toHaveBeenCalledWith(
      'antigravity',
      expect.objectContaining({ sessionId: ANTIGRAVITY_UUID }),
    );
    expect(runtime.sendLive).not.toHaveBeenCalled();
  });
});
