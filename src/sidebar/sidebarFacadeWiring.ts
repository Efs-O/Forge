/**
 * Builds the `ForgeHostFacade` the remote runtime and other extensions drive.
 *
 * Split out of `SidebarProvider`'s constructor: this is construction, not
 * behaviour — every entry forwards to a collaborator `wireSidebar` already built.
 */

import type { IBackendPool } from '../backend/BackendPool';
import type { ForgeConfig } from '../config/types';
import { findConversation, type SidebarRuntime } from './conversation/sessionTypes';
import type { SidebarRuntimeParts } from './sidebarWiring';
import type { UserQuestionService } from './UserQuestionService';
import type { UserNotificationService } from './UserNotificationService';
import { SidebarHostFacade, type ForgeHostFacade } from './ForgeHostFacade';
import { get } from '../agentMesh/links/chatAgentLinks';
import { resolveInboundAgentTarget } from '../agentMesh/links/inboundAgentRouting';
import type { AskAgentRequest, AskAgentResult } from '../agentMesh/links/askAgentService';
import type { AgentLink } from '../agentMesh/links/chatAgentLinks';
import { reportedContextTokens, scaleContextParts } from '../util/contextBudget';
import { appendDisplayNotice } from './conversation/displayNotices';
import { armNewChatClanker, clankerNewChatsFor } from './chatClanker';
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';

export interface SidebarFacadeDeps {
  runtime: SidebarRuntimeParts;
  getSidebar: () => SidebarRuntime;
  pool: IBackendPool;
  questions: UserQuestionService;
  notifications: UserNotificationService;
  /** Save one chat after its Clanker flag is written: a toggle has no turn running
   *  to carry the save, so whoever armed the chat has to make it. */
  persistConversation: (conversationId: string) => void;
  interrupt: (conversationId: string) => Promise<void>;
  unloadModels: () => Promise<void>;
  restartModel: (modelName: string) => Promise<void>;
  workspaceRoot: string | undefined;
  /** The live config, read at open time so a policy edit applies to the next chat.
   *  Only `approvals.clanker_new_chats` is read here: the owner's switch that says
   *  whether a chat the OWNER opens starts in Clanker (`chatClanker.ts`). */
  getConfig: () => ForgeConfig;
  persistSession: () => void;
  postSessionSync: () => void;
  postConversationNotice: (conversationId: string, message: string) => void;
  askAgent: (
    conversationId: string,
    request: AskAgentRequest,
    signal: AbortSignal,
    onSessionLinked?: (link: AgentLink) => void,
    onAccepted?: (link: AgentLink) => void,
  ) => Promise<AskAgentResult>;
  cancelAgentAsk?: (conversationId: string) => void;
}

type FacadeDeps = ConstructorParameters<typeof SidebarHostFacade>[0];

function buildConversationMethods(
  deps: SidebarFacadeDeps,
): Pick<
  FacadeDeps,
  | 'createConversation'
  | 'restoreConversation'
  | 'send'
  | 'runContactPrompt'
  | 'cancelContactPrompts'
  | 'cancel'
  | 'interrupt'
  | 'queueIntent'
  | 'applyAutoTitle'
  | 'compact'
  | 'setConversationModel'
> {
  const { agentLoop, slashHandler, tabs, send, requestChains } = deps.runtime;
  return {
    createConversation: (options) => {
      const conversation = tabs.create({
        ...(options.activate === undefined ? {} : { activate: options.activate }),
        ...(options.workFolder ? { workFolder: options.workFolder } : {}),
      });
      if (conversation && options.openedBy) {
        bridgeSurface()?.inherit(options.openedBy, conversation.id);
        conversation.opened_by = options.openedBy;
      }
      // The Telegram stamp the create site asked for: stored on the chat once,
      // never changed, so the badge outlives the binding and the reload.
      if (conversation && options.originChannel)
        conversation.origin_channel = options.originChannel;
      const armed = armNewChatClanker(
        conversation,
        {
          clankerNewChats: clankerNewChatsFor(deps.getConfig()),
          ...(options.openedBy
            ? {
                openedBy: options.openedBy,
                parentArmed: agentLoop.getClankerMode(options.openedBy),
              }
            : {}),
          ...(options.clanker === false ? { clankerRefused: true } : {}),
        },
        {
          setClankerMode: (conversationId, on) => agentLoop.setClankerMode(conversationId, on),
          showConversationNotice: deps.postConversationNotice,
        },
      );
      if (conversation && (options.openedBy || options.originChannel || armed)) {
        deps.persistSession();
        deps.postSessionSync();
      }
      return conversation;
    },
    restoreConversation: (conversationId, options) => {
      if (!tabs.hasConversation(conversationId)) {
        throw new Error('Forge: conversation could not be restored.');
      }
      return tabs.restore(conversationId, options);
    },
    send: (conversationId, text, attachments, options) =>
      send.send(
        text,
        attachments,
        conversationId,
        options?.sender || options?.origin || options?.onStarted
          ? {
              ...(options?.sender ? { sender: options.sender } : {}),
              ...(options?.origin ? { origin: options.origin } : {}),
              ...(options?.onStarted ? { onStarted: options.onStarted } : {}),
            }
          : undefined,
        {
          ...(options?.remoteRequestId ? { remoteRequestId: options.remoteRequestId } : {}),
          echoPrompt: true,
        },
      ),
    runContactPrompt: (text, systemPromptText, options) =>
      agentLoop.runContactPrompt(text, systemPromptText, options),
    cancelContactPrompts: () => agentLoop.cancelContactPrompts(),
    cancel: async (conversationId, reason) => {
      requestChains.markCancelling(conversationId);
      deps.cancelAgentAsk?.(conversationId);
      await agentLoop.cancel(conversationId, reason);
    },
    interrupt: (conversationId) => deps.interrupt(conversationId),
    queueIntent: (conversationId) => requestChains.suppressContinuation(conversationId),
    applyAutoTitle: (conversationId, title) => {
      if (!tabs.hasConversation(conversationId)) return false;
      tabs.rename(conversationId, title, 'auto');
      return true;
    },
    compact: (conversationId, options) =>
      slashHandler.compactConversation(conversationId, {
        auto: false,
        ...(options?.trigger ? { trigger: options.trigger } : {}),
        ...(options?.remoteOrigin ? { remoteOrigin: options.remoteOrigin } : {}),
      }),
    setConversationModel: (conversationId, modelName) =>
      tabs.setModelById(conversationId, modelName),
  };
}

function buildApprovalAndQuestionMethods(
  deps: SidebarFacadeDeps,
): Pick<
  FacadeDeps,
  | 'addApprovalSink'
  | 'pendingApprovalForConversation'
  | 'hasPendingQuestion'
  | 'resolveApproval'
  | 'resetApprovals'
  | 'addQuestionSink'
  | 'answerQuestion'
  | 'answerQuestionStructured'
  | 'skipQuestion'
  | 'dismissQuestion'
  | 'getPendingApproval'
  | 'onUserNotification'
  | 'setReachProbe'
> {
  const { agentLoop, slashHandler } = deps.runtime;
  const { questions, notifications } = deps;
  return {
    addApprovalSink: (sink) => agentLoop.addApprovalSink(sink),
    pendingApprovalForConversation: (conversationId) =>
      agentLoop.pendingApprovalForConversation(conversationId),
    hasPendingQuestion: (conversationId) => questions.hasPending(conversationId),
    resolveApproval: (id, approved, source) => agentLoop.resolveConfirmation(id, approved, source),
    resetApprovals: (conversationId) => slashHandler.resetApprovals(conversationId),
    addQuestionSink: (sink) => questions.addSink(sink),
    answerQuestion: (id, text) => questions.answer(id, text),
    answerQuestionStructured: (id, answer) => questions.answerStructured(id, answer),
    skipQuestion: (id) => questions.skip(id),
    dismissQuestion: (id) => questions.dismiss(id),
    getPendingApproval: () => agentLoop.pendingApproval(),
    onUserNotification: (sink) => notifications.addSink(sink),
    setReachProbe: (probe) => notifications.setReachProbe(probe),
  };
}

function buildSessionStateMethods(
  deps: SidebarFacadeDeps,
): Pick<
  FacadeDeps,
  | 'getActiveConversationId'
  | 'getOpenConversations'
  | 'getArchivedConversations'
  | 'getRequestChains'
  | 'getStreamingConversationIds'
  | 'getModelDemandConversationIds'
  | 'getSessionActiveMs'
  | 'capBlockers'
  | 'routeInboundAgent'
  | 'getAgentLink'
  | 'setRecoveryReplyRoute'
  | 'askAgent'
  | 'showConversationNotice'
  | 'recordConversationNotice'
  | 'clankerMode'
  | 'setClankerMode'
  | 'contextBudget'
  | 'contextBreakdown'
> {
  const { agentLoop, tabs, requestChains, budget } = deps.runtime;
  return {
    getActiveConversationId: () => deps.getSidebar().activeConversationId,
    getOpenConversations: () => deps.getSidebar().conversations,
    getArchivedConversations: () => deps.getSidebar().history,
    getRequestChains: () => requestChains.status(),
    getStreamingConversationIds: () => agentLoop.getStreamingIds(),
    getModelDemandConversationIds: () => agentLoop.getModelDemandIds(),
    getSessionActiveMs: (conversation) => agentLoop.getSessionActiveMs(conversation),
    capBlockers: (options) => tabs.capBlockers(options),
    routeInboundAgent: async (sender, selection, requireRoom) => {
      const result = await resolveInboundAgentTarget(
        {
          sidebar: deps.getSidebar(),
          sender,
          selection,
          ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
          createChat: () =>
            tabs.create({
              activate: false,
              ...(selection.workFolder ? { workFolder: selection.workFolder } : {}),
            }),
          restoreChat: (id) => tabs.restore(id, { activate: true }),
          persist: deps.persistSession,
        },
        requireRoom,
      );
      deps.postSessionSync();
      return result;
    },
    getAgentLink: (conversationId, kind) => {
      const state = deps.getSidebar();
      const chat = [...state.conversations, ...state.history].find(
        (item) => item.id === conversationId,
      );
      return chat ? get(chat, kind) : undefined;
    },
    setRecoveryReplyRoute: (conversationId, route) => {
      const conversation =
        findConversation(deps.getSidebar(), conversationId) ??
        deps.getSidebar().history.find((item) => item.id === conversationId);
      if (!conversation) return false;
      if (route) conversation.recoveryReplyRoute = route;
      else delete conversation.recoveryReplyRoute;
      deps.persistConversation(conversationId);
      return true;
    },
    askAgent: (conversationId, request, signal, onSessionLinked, onAccepted) =>
      deps.askAgent(conversationId, request, signal, onSessionLinked, onAccepted),
    showConversationNotice: deps.postConversationNotice,
    recordConversationNotice: (conversationId, message) => {
      const conversation = findConversation(deps.getSidebar(), conversationId);
      if (!conversation) return false;
      appendDisplayNotice(conversation, message);
      deps.persistConversation(conversationId);
      deps.postSessionSync();
      return true;
    },
    clankerMode: (conversationId) => agentLoop.getClankerMode(conversationId),
    setClankerMode: (conversationId, on) => {
      agentLoop.setClankerMode(conversationId, on);
      if (findConversation(deps.getSidebar(), conversationId))
        deps.persistConversation(conversationId);
    },
    contextBudget: (conversationId) => {
      const conv = findConversation(deps.getSidebar(), conversationId);
      return conv ? budget.resolvedSnapshot(conv) : undefined;
    },
    contextBreakdown: (conversationId) => {
      const conv = findConversation(deps.getSidebar(), conversationId);
      const parts = conv?.contextTrimState?.lastRequestParts;
      return conv && parts ? scaleContextParts(parts, reportedContextTokens(conv)) : undefined;
    },
  };
}

function buildModelAndActivityMethods(
  deps: SidebarFacadeDeps,
): Pick<
  FacadeDeps,
  | 'onCompactionEvent'
  | 'onHostActivity'
  | 'emitHostActivity'
  | 'hostActivityListenerCount'
  | 'takeTurnSpeedLine'
  | 'onAgentProgress'
  | 'unloadModels'
  | 'unloadConversationModel'
  | 'restartModel'
  | 'backendProcesses'
> {
  const { agentLoop, slashHandler, tabs, turnSpeeds } = deps.runtime;
  return {
    onCompactionEvent: (listener) => slashHandler.onCompactionEvent(listener),
    onHostActivity: (listener) => slashHandler.onHostActivity(listener),
    emitHostActivity: (event) => slashHandler.emitActivity(event),
    hostActivityListenerCount: () => slashHandler.hostActivityListenerCount(),
    takeTurnSpeedLine: (conversationId) => turnSpeeds.takeLine(conversationId),
    onAgentProgress: (listener) => agentLoop.onAgentProgress(listener),
    unloadModels: () => deps.unloadModels(),
    unloadConversationModel: (conversationId) => tabs.unloadModelOf(conversationId),
    restartModel: (modelName) => deps.restartModel(modelName),
    backendProcesses: () => deps.pool.backendProcesses(),
  };
}

export function createSidebarHostFacade(deps: SidebarFacadeDeps): ForgeHostFacade {
  return new SidebarHostFacade({
    ...buildConversationMethods(deps),
    ...buildApprovalAndQuestionMethods(deps),
    ...buildSessionStateMethods(deps),
    ...buildModelAndActivityMethods(deps),
  });
}
