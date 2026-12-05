/**
 * The one routing decision for a prompt: a busy chat's inbox, or a new turn.
 *
 * Split out of `sidebarWiring.ts`. The webview's sends and Forge's background
 * exit notices share this router, so a notice reaches a busy chat exactly the
 * way a typed message does.
 */

import { randomUUID } from 'crypto';
import { createSidebarPromptRouter } from './backgroundExitNotice';
import type { AgentLoop } from './AgentLoop';
import type { MidTurnInbox } from '../agent/MidTurnInbox';
import type { RequestChainLifecycle } from './RequestChainLifecycle';
import type { SendPipeline } from './SendPipeline';
import type { SidebarPromptRouter } from './backgroundExitNotice';
import type { SidebarHost } from './sidebarWiring';

export function wirePromptRouter(options: {
  host: SidebarHost;
  requestChains: RequestChainLifecycle;
  midTurnInbox: MidTurnInbox;
  agentLoop: AgentLoop;
  send: SendPipeline;
}): SidebarPromptRouter {
  const { host, requestChains, midTurnInbox, agentLoop, send } = options;
  return createSidebarPromptRouter({
    activeId: () => host.getSidebar().activeConversationId,
    isReserved: (id) => requestChains.isReserved(id),
    addTell: ({ conversationId, text, internal, tellId, createdAt, origin, ownerAuthored }) =>
      midTurnInbox.add(conversationId, {
        id: tellId ?? randomUUID(),
        text,
        ...(internal ? { internal: true } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(origin ? { origin } : {}),
        ...(ownerAuthored ? { ownerAuthored: true } : {}),
      }),
    removeTell: (id, tellId) => midTurnInbox.remove(id, tellId),
    markSendNow: (id, tellId) => midTurnInbox.markSendNow(id, tellId),
    isStreaming: (id) => agentLoop.isStreamingConv(id),
    interruptForSteering: async (id) => {
      requestChains.markCancelling(id, 'interrupted');
      await agentLoop.interrupt(id);
    },
    send: ({
      text,
      attachments,
      conversationId,
      echoPrompt,
      internal,
      createdAt,
      onAdmitted,
      origin,
      ownerAuthored,
    }) =>
      send.send(
        text,
        attachments,
        conversationId,
        {
          ...(internal ? { internal: true } : {}),
          ...(origin ? { origin } : {}),
          ...(ownerAuthored ? { ownerAuthored: true } : {}),
        },
        {
          ...(echoPrompt ? { echoPrompt: true } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(onAdmitted ? { onAdmitted } : {}),
        },
      ),
    isOpen: (id) => host.getSidebar().conversations.some((conversation) => conversation.id === id),
  });
}
