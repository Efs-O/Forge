/** The two read-only reports the agent bus shows a peer window: this window's
 *  chat list, and one chat's recent exchanges. They take the three host facts
 *  they read and nothing else, so the route-dependency module keeps its own
 *  wider host shape without this module importing it back. */

import type { ForgeConfig } from '../config/types';
import type { ChatsReport } from '../backend/agentChatReadRoute';
import { chatRefs, closedChatRefs } from '../tools/chatMessageResolver';
import { chatNotOpenHereMessage } from '../agentMesh/links/inboundAgentRouting';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import { busModelIds } from './agentBusSubmission';

export interface AgentRouteReportHosts {
  getFacade(): ForgeHostFacade;
  getConfig(): ForgeConfig;
  workspaceRoot: string;
}

export function buildChatsReport(hosts: AgentRouteReportHosts, windowId: string): ChatsReport {
  const status = hosts.getFacade().status();
  // A card this window cannot tie to a chat blocks every chat it reports:
  // the guard exists to stop a steer interrupting a question the owner has
  // not answered, and reading "no card anywhere" from a missing id is the
  // wrong way to be wrong.
  const approval = status.pendingApproval;
  const blocksApproval = (id: string) =>
    approval !== undefined &&
    (approval.conversationId === undefined || approval.conversationId === id);
  const epochs = new Map(
    status.requestChains.map((chain) => [chain.conversationId, chain.userIntentEpoch]),
  );
  const report = (refs: ReturnType<typeof chatRefs>, closed: boolean): ChatsReport['chats'] =>
    refs.map((chat) => {
      const epoch = epochs.get(chat.id);
      // A chat that pins none runs on this window's active model, and a peer
      // counting its chats has to be told that: without it an unpinned running
      // chat would charge no server, and the running-chat cap would miss it.
      const model = chat.model ?? hosts.getConfig().active_model ?? undefined;
      return {
        id: chat.id,
        title: chat.title,
        running: chat.running,
        closed,
        awaitingApproval: !closed && blocksApproval(chat.id),
        // The same distinction this window makes for itself: a chat parked on a
        // question holds no server, and a peer must not charge one for it
        // (BL-074).
        modelDemand: !closed && status.modelDemandConversationIds.includes(chat.id),
        ...(epoch === undefined ? {} : { userIntentEpoch: epoch }),
        ...(model ? { model } : {}),
      };
    });
  return {
    windowId,
    workspace: hosts.workspaceRoot,
    models: [...busModelIds(hosts.getConfig())],
    chats: [...report(chatRefs(status), false), ...report(closedChatRefs(status), true)],
  };
}

export function buildPeerViewReport(
  hosts: AgentRouteReportHosts,
  conversationId: string,
  count: number,
  windowId: string,
) {
  const facade = hosts.getFacade();
  const status = facade.status();
  const open = chatRefs(status).find((chat) => chat.id === conversationId);
  const closed = open
    ? undefined
    : closedChatRefs(status).find((chat) => chat.id === conversationId);
  const chat = open ?? closed;
  if (!chat) {
    return {
      ok: false as const,
      status: 404 as const,
      error: chatNotOpenHereMessage(conversationId),
    };
  }
  // One more than the caller asked for, so "there was more" is a measurement
  // taken here rather than a guess made at the far end.
  const fetched = facade.recentExchanges(conversationId, count + 1);
  return {
    ok: true as const,
    report: {
      windowId,
      workspace: hosts.workspaceRoot,
      conversationId,
      title: chat.title,
      closed: closed !== undefined,
      streaming: status.streamingConversationIds.includes(conversationId),
      clamped: fetched.length > count,
      exchanges: fetched.slice(Math.max(fetched.length - count, 0)),
    },
  };
}
