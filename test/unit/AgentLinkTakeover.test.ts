import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { admitInboundMessage } from '../../src/backend/agentInboundAdmission';
import { AgentRouteHttpError } from '../../src/backend/agentRouteFields';
import { BusTurnWatch } from '../../src/agentMesh/bus/busTurnWatch';
import {
  rebuildIndex,
  type AgentLink,
  type AgentSender,
} from '../../src/agentMesh/links/chatAgentLinks';
import {
  InboundAgentChatNotOpenError,
  resolveInboundAgentTarget,
  type InboundAgentTarget,
} from '../../src/agentMesh/links/inboundAgentRouting';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { InboxMessageOptions } from '../../src/agentMesh/bus/agentInbox';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import type { AgentRoutesDeps } from '../../src/backend/agentRoutesDeps';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeConfig } from '../../src/config/types';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { RecoveryReplyRoute } from '../../src/agentMesh/links/pendingAgentReplies';
import { buildAgentRouteDeps, type AgentRouteDepsHosts } from '../../src/vscode/agentRouteDeps';

/**
 * Plan Phase A at the admission boundary: a `--to` from another session of the
 * same kind takes a chat's link over instead of being refused (A1), the
 * takeover notice is shown once on the target chat (A5), routing errors answer
 * 409 with their own message instead of a bare 500 (A8), and a takeover drops
 * an armed recovery route with the same notice a newer same-sender message
 * gets (A7).
 */

const SENDER: AgentSender = { kind: 'claude', sessionId: '11111111-2222-4333-8444-555555555555' };
const OTHER: AgentSender = { kind: 'claude', sessionId: 'abcdef12-3456-4890-abcd-ef1234567890' };

function linkFor(sessionId: string, title: string): AgentLink {
  return {
    kind: 'claude',
    sessionId,
    cwd: '/workspace',
    title,
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'first-inbound',
  };
}

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** The admission bag over the real `buildAgentRouteDeps` wiring, with the
 *  routing itself replaced and the window faked. */
function admissionFixture(
  options: {
    routed?: InboundAgentTarget;
    routingError?: Error;
    recoveryRoute?: RecoveryReplyRoute;
    facade?: ForgeHostFacade;
  } = {},
) {
  const notices: Array<{ conversationId: string; message: string }> = [];
  const display: Array<{ conversationId: string; message: string }> = [];
  const dropped: string[] = [];
  let route = options.recoveryRoute;
  const facade =
    options.facade ??
    ({
      status: () => ({ conversations: [], streamingConversationIds: [] }),
      getConversation: () => ({ id: 'c1', recoveryReplyRoute: route, messages: [] }),
      setRecoveryReplyRoute: (conversationId: string, next: RecoveryReplyRoute | undefined) => {
        dropped.push(conversationId);
        route = next;
        return true;
      },
      showConversationNotice: (conversationId: string, message: string) =>
        notices.push({ conversationId, message }),
      recordConversationNotice: (conversationId: string, message: string) => {
        display.push({ conversationId, message });
        return true;
      },
    } as unknown as ForgeHostFacade);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-link-takeover-'));
  temporaryRoots.push(home);
  const hosts: AgentRouteDepsHosts = {
    getFacade: () => facade,
    getConfig: () => ({}) as ForgeConfig,
    workspaceRoot: '/workspace',
    home,
    inbox: {
      accept: () => ({ position: 1, id: 'm1' }),
      cancel: () => 1,
      release: () => true,
      isQueued: () => false,
      pendingFrom: () => 0,
      queuedTargetConversation: () => undefined,
    },
    watch: new BusTurnWatch(),
    pendingReplies: new PendingAgentReplies(path.join(home, '.forge', 'agent-bus')),
    askRuntime: {} as AskAgentRuntime,
    getRemoteRuntime: () => undefined,
    isFocused: () => true,
  };
  const resolveInboundAgent: NonNullable<AgentRoutesDeps['resolveInboundAgent']> =
    options.routingError
      ? async () => {
          throw options.routingError;
        }
      : async () => options.routed as InboundAgentTarget;
  const deps: AgentRoutesDeps = {
    ...buildAgentRouteDeps(hosts),
    resolveInboundAgent,
  };
  return { deps, notices, display, dropped };
}

const takeoverTarget = {
  conversationId: 'c1',
  title: 'Review chat',
  sender: { kind: 'claude' as const, sessionId: SENDER.sessionId, title: 'Their chat' },
  link: linkFor(SENDER.sessionId, 'Their chat'),
  replacedLink: linkFor(OTHER.sessionId, 'Old session'),
};
const followUpTarget = {
  conversationId: 'c1',
  title: 'Review chat',
  sender: { kind: 'claude' as const, sessionId: SENDER.sessionId, title: 'Their chat' },
  link: linkFor(SENDER.sessionId, 'Their chat'),
};

async function admit(
  deps: AgentRoutesDeps,
  messageOptions: InboxMessageOptions = { from: 'claude' },
) {
  return admitInboundMessage({ from: 'claude', sender: SENDER, messageOptions, deps });
}

describe('a takeover at admission', () => {
  it('shows the takeover notice once on the target chat (A5)', async () => {
    const state = admissionFixture({ routed: takeoverTarget });
    await admit(state.deps);
    expect(state.display).toEqual([
      {
        conversationId: 'c1',
        message:
          'Claude session "Their chat" now talks with this chat; it replaced session abcdef12.',
      },
    ]);
  });

  it('shows no takeover notice when the same session sends again (no link change)', async () => {
    const state = admissionFixture({ routed: followUpTarget });
    await admit(state.deps);
    expect(state.display).toEqual([]);
  });

  it('drops an armed recovery route with the existing notice, exactly as a newer same-sender message does (A7)', async () => {
    const route: RecoveryReplyRoute = {
      exchangeId: '00000000-0000-4000-8000-000000000301',
      sender: { kind: 'claude', sessionId: OTHER.sessionId, title: 'Old session' },
      conversationId: 'c1',
      workspace: '/workspace',
      createdAt: 1,
    };
    const takeover = admissionFixture({ routed: takeoverTarget, recoveryRoute: route });
    await admit(takeover.deps);
    expect(takeover.dropped).toEqual(['c1']);
    expect(takeover.notices).toEqual([
      {
        conversationId: 'c1',
        message:
          'A newer agent message arrived in this chat, so its later replies go to the newer sender.',
      },
    ]);

    // A newer message from the same sender drops it the same way: same call,
    // same notice, nothing takeover-specific about it.
    const followUp = admissionFixture({ routed: followUpTarget, recoveryRoute: route });
    await admit(followUp.deps);
    expect(followUp.dropped).toEqual(['c1']);
    expect(followUp.notices).toEqual(takeover.notices);
  });
});

describe('routing errors at admission (A8)', () => {
  it('maps a routing Error to a 409 with its own message', async () => {
    const state = admissionFixture({ routingError: new Error('Forge could not open a new chat.') });
    await expect(admit(state.deps)).rejects.toEqual(
      expect.objectContaining({ status: 409, message: 'Forge could not open a new chat.' }),
    );
  });

  it('keeps a routing AgentRouteHttpError at its own status', async () => {
    const state = admissionFixture({ routingError: new AgentRouteHttpError(418, 'teapot') });
    await expect(admit(state.deps)).rejects.toEqual(
      expect.objectContaining({ status: 418, message: 'teapot' }),
    );
  });

  it('keeps the 404 for a chat that is not open in this window', async () => {
    const state = admissionFixture({ routingError: new InboundAgentChatNotOpenError('c9') });
    await expect(admit(state.deps)).rejects.toEqual(
      expect.objectContaining({
        status: 404,
        message:
          'Forge chat "c9" is not open in this window. If it is open in another Forge window, send from a session linked there.',
      }),
    );
  });
});

describe('the who report row (AC4)', () => {
  it('names the session `claude · <chat title>` with no doubled kind', async () => {
    // The link title comes from the real routing for a titled chat, and the
    // who report prints `<kind> · <title>` — the kind must not appear twice.
    rebuildIndex([]);
    const active: ConversationRuntime = {
      id: 'c1',
      title: 'Release plan',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
    };
    const target = await resolveInboundAgentTarget({
      sidebar: { activeConversationId: 'c1', conversations: [active], history: [] },
      sender: SENDER,
      selection: {},
      workspaceRoot: '/workspace',
      createChat: () => undefined,
      restoreChat: () => undefined,
      persist: () => undefined,
    });
    expect(target.link.title).toBe('Release plan');
    const state = admissionFixture({
      facade: {
        status: () => ({
          conversations: [{ id: 'c1', title: 'Release plan' }],
          streamingConversationIds: [],
        }),
        getAgentLink: (conversationId: string, kind: string) =>
          kind === 'claude' && conversationId === 'c1' ? target.link : undefined,
        pendingApprovalForConversation: () => undefined,
      } as unknown as ForgeHostFacade,
    });
    expect(state.deps.who?.()).toContainEqual(
      expect.objectContaining({
        session: 'claude · Release plan',
        detail: 'Release plan',
        activity: 'idle',
      }),
    );
  });
});
