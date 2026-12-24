import * as path from 'path';
import * as vscode from 'vscode';
import { busPaths, removeLegacyAliasFiles } from '../agentMesh/bus/agentBus';
import { rememberClaudeReopen } from '../agentMesh/bus/claudeReopen';
import { claudeSessionIsLive } from '../agentMesh/bus/claudePeer';
import type { SelfWindow } from '../agentMesh/bus/selfWindow';
import { EXCHANGES_LOG_NAME } from '../agentMesh/state/exchangeLog';
import {
  MESH_MAINTENANCE_INTERVAL_MS,
  runMeshMaintenance,
} from '../agentMesh/state/meshMaintenance';
import { setBoardContext } from '../agentMesh/state/meshContext';
import { AgentInbox, type InboxMessageOptions } from '../agentMesh/bus/agentInbox';
import { AgentRoutes } from '../backend/agentRoutes';
import { expandAlias } from '../config/ConfigResolver';
import type { ForgeConfig } from '../config/types';
import type { HostActivity, HostConversations } from '../sidebar/hostFacadeRoles';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import type { SidebarPromptRouter } from '../sidebar/backgroundExitNotice';
import type { MidTurnTellDrain } from '../agent/MidTurnTellDrain';
import type { MidTurnDrainResult } from '../agent/MidTurnInbox';
import type { BusTurnEnd } from '../agentMesh/bus/agentInbox';
import { busMessageActivityText, busTarget, submitBusMessage } from './agentBusSubmission';
import { BusTurnWatch } from '../agentMesh/bus/busTurnWatch';
import type { RemoteRuntime } from '../remote/RemoteRuntime';
import { PendingAgentReplies } from '../agentMesh/links/pendingAgentReplies';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import type { AskAgentRuntime } from '../agentMesh/links/askAgentService';
import { makeAgentReplyLifecycle } from '../agentMesh/links/agentReplyLifecycle';
import { backgroundExecutionManager } from '../tools/BackgroundExecutionManager';
import { activeChatIds } from '../tools/chatMessageResolver';
import { abortInFlightRelays } from '../agentMesh/links/agentToAgentRelay';
import { abortInFlightDirectAsks } from '../agentMesh/links/directAgentAsk';
import { buildAgentRouteDeps } from './agentRouteDeps';
import type { ForgeRequestOutcome } from '../sidebar/turn/turnOutcome';
import { subscribeConversationSettled } from '../chat/workerChatWake';
import { getLogger } from '../util/logger';
import { unattendedConversations } from '../chat/unattendedConversations';

const log = getLogger();

type ReplyLifecycleHandlers = Pick<
  ReturnType<typeof makeAgentReplyLifecycle>,
  | 'onAgentTurnStarted'
  | 'onAgentTurnFinished'
  | 'onAgentTurnsFinished'
  | 'onConversationTurnFinished'
>;

/** Owns the replies claimed by one running conversation until its chain settles. */
export function createAgentBusMidTurnReplies(deps: {
  inbox: AgentInbox;
  getFacade(): HostConversations & HostActivity;
  replyLifecycle: ReplyLifecycleHandlers;
}): {
  source(conversationId: string): Promise<MidTurnDrainResult>;
  settled(conversationId: string, outcome: ForgeRequestOutcome): Promise<void>;
  dispose(): void;
} {
  const pendingByConversation = new Map<string, InboxMessageOptions[]>();
  const failedSettlements = new Map<string, { turns: InboxMessageOptions[]; end: BusTurnEnd }[]>();
  const settling = new Set<string>();
  return {
    source: async (conversationId) => {
      const facade = deps.getFacade();
      const job = unattendedConversations.jobMeta(conversationId);
      const claimed = deps.inbox.claimMidTurn(
        conversationId,
        (options) => busTarget(facade, options?.from, options?.targetConversationId),
        {
          unattended: unattendedConversations.has(conversationId),
          ...(job ? { jobId: job.jobId } : {}),
        },
      );
      const claimedReplies = claimed.flatMap((item) =>
        item.options?.sender ? [item.options] : [],
      );
      if (claimedReplies.length) {
        const waiting = pendingByConversation.get(conversationId) ?? [];
        waiting.push(...claimedReplies);
        pendingByConversation.set(conversationId, waiting);
      }
      for (const item of claimed) {
        const options = item.options;
        if (options?.sender) await deps.replyLifecycle.onAgentTurnStarted(options);
        const text = busMessageActivityText(item.content, options?.sender);
        if (text) {
          facade.emitHostActivity?.({
            conversationId,
            text,
          });
        }
      }
      // A claim joins an already-running turn; it does not start a new bus turn
      // and must not create an F-08 status file of its own.
      return {
        messages: claimed.map((item) => ({
          role: 'user' as const,
          content: item.content,
          midTurn: true,
        })),
      };
    },
    settled: async (conversationId, outcome) => {
      const claimed = pendingByConversation.get(conversationId);
      // ConversationTabs.close invalidates the request chain before removing its
      // tab; SendPipeline settles that chain as cancelled through this listener.
      pendingByConversation.delete(conversationId);
      const queue = failedSettlements.get(conversationId) ?? [];
      if (claimed?.length) queue.push({ turns: claimed, end: toBusTurnEnd(outcome) });
      if (!queue.length) return;
      failedSettlements.set(conversationId, queue);
      if (settling.has(conversationId)) return;
      settling.add(conversationId);
      // One settlement for the whole claimed set, so a turn that answered
      // seventeen messages sends their common answer once instead of seventeen
      // times; `onAgentTurnsFinished` groups them itself and keeps a group of
      // one on the single-exchange path.
      try {
        while (queue.length) {
          const next = queue[0];
          await deps.replyLifecycle.onAgentTurnsFinished(next.turns, next.end);
          queue.shift();
        }
        failedSettlements.delete(conversationId);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log.error(`[agentMessagingSetup] claimed reply settlement failed: ${detail}`);
      } finally {
        settling.delete(conversationId);
      }
    },
    dispose: () => {
      pendingByConversation.clear();
      failedSettlements.clear();
    },
  };
}

function toBusTurnEnd(outcome: ForgeRequestOutcome): BusTurnEnd {
  return outcome.kind === 'failed'
    ? {
        kind: 'failed',
        error: outcome.error,
        ...(outcome.finalText ? { finalText: outcome.finalText } : {}),
      }
    : { kind: outcome.kind, ...(outcome.finalText ? { finalText: outcome.finalText } : {}) };
}

/** What `setupAgentMessaging` hands to the window that owns it: the routes, and
 *  the one startup task that has to wait for this window's sidebar. */
export interface AgentMessagingWiring {
  routes: AgentRoutes;
  /** Recover pending replies after conversations load and announce replies for newly linked sessions. */
  recoverPendingReplies(): Promise<void>;
}

type SidebarMessagingTarget = {
  getHostFacade(): ForgeHostFacade;
  readonly tellDrain: MidTurnTellDrain;
  deliverChatMessage: SidebarPromptRouter['deliverChatMessage'];
  /** Recovery-reply routing, rule 3: a background-exit notice still queued for
   *  this chat. Absent means "none". */
  hasPendingBackgroundExit?: (conversationId: string) => boolean;
};

function startMeshMaintenance(context: vscode.ExtensionContext, root: string): void {
  const runMaintenance = (): void => {
    void runMeshMaintenance(root).catch((error: unknown) => {
      log.error(`[agentMessagingSetup] mesh maintenance failed: ${String(error)}`);
    });
  };
  runMaintenance();
  const maintenanceTimer = setInterval(runMaintenance, MESH_MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();
  context.subscriptions.push({ dispose: () => clearInterval(maintenanceTimer) });
}

function createBusInbox(params: {
  getSidebar: () => SidebarMessagingTarget;
  getConfig: () => ForgeConfig;
  watch: BusTurnWatch;
  replyLifecycle: ReturnType<typeof makeAgentReplyLifecycle>;
  registerTellSource: () => void;
}): AgentInbox {
  const { getSidebar, getConfig, watch, replyLifecycle, registerTellSource } = params;
  return new AgentInbox({
    isBusy: (options?: InboxMessageOptions) => {
      if (options?.newChat) return false;
      const facade = getSidebar().getHostFacade();
      registerTellSource(); // every queued message asks this first
      // The same "mid-turn" the chat list reports: `activeChatIds` is what
      // `chatRefs` builds `message_chat list` and `GET /agent/chats` from, and
      // `SendPipeline` refuses a prompt into any chat in it. A chain can outlive
      // the streaming turn, and starting here would then fail the message and
      // drop it, where waiting delivers it in order a moment later.
      return activeChatIds(facade.status()).has(
        busTarget(facade, options?.from, options?.targetConversationId),
      );
    },
    laneOf: (options?: InboxMessageOptions) => {
      if (options?.newChat) return undefined;
      const facade = getSidebar().getHostFacade();
      registerTellSource();
      return busTarget(facade, options?.from, options?.targetConversationId);
    },
    submit: async (prompt, options?: InboxMessageOptions) => {
      const facade = getSidebar().getHostFacade();
      watch.attach(facade);
      await vscode.commands.executeCommand('workbench.view.extension.forge-sidebar');
      // An alias is resolved here so the chat stores the model id its picker shows.
      const model = options?.model && expandAlias(getConfig(), options.model);
      return submitBusMessage(facade, prompt, model ? { ...options, model } : options);
    },
    warn: (message) => void vscode.window.showWarningMessage(message),
    ...replyLifecycle,
  });
}

function createTellSourceRegistrar(params: {
  getSidebar: () => SidebarMessagingTarget;
  claimedReplies: ReturnType<typeof createAgentBusMidTurnReplies>;
  getInbox: () => AgentInbox;
}): () => void {
  const { getSidebar, claimedReplies, getInbox } = params;
  let registered = false;
  return (): void => {
    if (registered) return;
    const inboxInstance = getInbox();
    getSidebar().tellDrain.registerSource(
      'agent-bus',
      claimedReplies.source,
      (conversationId, callback) => {
        const facade = getSidebar().getHostFacade();
        return inboxInstance.onClaimableMidTurnAdded(
          conversationId,
          (options) => busTarget(facade, options?.from, options?.targetConversationId),
          () => {
            const job = unattendedConversations.jobMeta(conversationId);
            return {
              unattended: unattendedConversations.has(conversationId),
              ...(job ? { jobId: job.jobId } : {}),
            };
          },
          callback,
        );
      },
    );
    registered = true;
  };
}

function createPendingReplyRecovery(
  replyLifecycle: ReturnType<typeof makeAgentReplyLifecycle>,
): () => Promise<void> {
  return async (): Promise<void> => {
    try {
      await replyLifecycle.recover();
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Forge could not recover pending agent replies: ${String(error)}`,
      );
    }
    try {
      await replyLifecycle.announceWaitingVerdicts();
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Forge could not announce the answers waiting for agent sessions: ${String(error)}`,
      );
    }
  };
}

/** A board wake goes into the chat like any message; a refused delivery throws. */
function boardWakeDelivery(
  getSidebar: () => SidebarMessagingTarget,
): (conversationId: string, text: string) => Promise<void> {
  return (conversationId, text) =>
    getSidebar()
      .deliverChatMessage(text, conversationId)
      .then((result) => {
        if (result.kind === 'refused') throw new Error(result.error);
      });
}

/** Round-5 finding 3's query: true when one of this chat's running background
 *  jobs started at or before `armedAt`, the moment its background route was
 *  armed — a job the armed route could still owe an answer. */
function jobStartedBefore(conversationId: string, armedAt: number): boolean {
  return backgroundExecutionManager
    .listRunningForConversation(conversationId)
    .some((job) => job.startedAt <= armedAt);
}

/** Mount inbox and agent messaging; defer sidebar-dependent recovery until the provider is available. */
export function setupAgentMessaging(
  context: vscode.ExtensionContext,
  getSidebar: () => SidebarMessagingTarget,
  getConfig: () => ForgeConfig,
  workspaceRoot: string,
  /** Where this window's bus address is published. `src/extension.ts` owns the
   *  holder and hands the same one to the tool layer, so `message_chat` reads
   *  the address this very setup wrote. */
  selfWindow: { current?: SelfWindow | undefined },
  getRemoteRuntime: () => RemoteRuntime | undefined = () => undefined,
): AgentMessagingWiring {
  const paths = busPaths();
  removeLegacyAliasFiles(paths, (message) => {
    void vscode.window.showWarningMessage(message);
  });
  setBoardContext({
    root: paths.root,
    workspace: workspaceRoot,
    log: path.join(paths.root, EXCHANGES_LOG_NAME),
  });
  startMeshMaintenance(context, paths.root);
  const pendingReplies = new PendingAgentReplies(busPaths().root);
  const askRuntime: AskAgentRuntime = makeAskAgentRuntime({ getConfig });
  const replyLifecycle = makeAgentReplyLifecycle({
    root: busPaths().root,
    workspaceRoot,
    pending: pendingReplies,
    runtime: askRuntime,
    getFacade: () => getSidebar().getHostFacade(),
    hasRunningBackgroundJobs: (conversationId) =>
      backgroundExecutionManager.listRunningForConversation(conversationId).length > 0,
    hasRunningBackgroundJobBefore: jobStartedBefore,
    hasPendingBackgroundExit: (conversationId) =>
      getSidebar().hasPendingBackgroundExit?.(conversationId) ?? false,
    showWarning: (message) => {
      void vscode.window.showWarningMessage(message);
    },
  });
  const watch = new BusTurnWatch();
  const inboxRef: { current?: AgentInbox } = {};
  const claimedRef: { current?: ReturnType<typeof createAgentBusMidTurnReplies> } = {};
  const registerTellSource = (): void => {
    if (!inboxRef.current || !claimedRef.current) return;
    registerTellSourceOnce();
  };
  const inbox = createBusInbox({
    getSidebar,
    getConfig,
    watch,
    replyLifecycle,
    registerTellSource,
  });
  inboxRef.current = inbox;
  const claimedReplies = createAgentBusMidTurnReplies({
    inbox,
    getFacade: () => getSidebar().getHostFacade(),
    replyLifecycle,
  });
  claimedRef.current = claimedReplies;
  const registerTellSourceOnce = createTellSourceRegistrar({
    getSidebar,
    claimedReplies,
    getInbox: () => inbox,
  });
  subscribeConversationSettled(claimedReplies.settled);
  subscribeConversationSettled((conversationId, outcome) =>
    replyLifecycle.onConversationTurnFinished(conversationId, toBusTurnEnd(outcome)),
  );
  context.subscriptions.push(inbox);
  context.subscriptions.push(watch);
  context.subscriptions.push({ dispose: () => (abortInFlightRelays(), abortInFlightDirectAsks()) });
  const routes = new AgentRoutes({
    ...buildAgentRouteDeps({
      getFacade: () => getSidebar().getHostFacade(),
      getConfig,
      workspaceRoot,
      inbox,
      watch,
      pendingReplies,
      askRuntime,
      getRemoteRuntime,
      getSelfWindow: () => selfWindow.current,
      rememberClaudeReopen: (sessionId) => rememberClaudeReopen(context.workspaceState, sessionId),
      isFocused: () => vscode.window.state.focused,
      deliverBoardWake: boardWakeDelivery(getSidebar),
    }),
    senderIsLive: (sender) =>
      sender.kind === 'claude' ? claudeSessionIsLive(sender.sessionId) : sender.kind === 'codex',
  });
  selfWindow.current = { busRoot: paths.root, windowId: routes.windowId, workspaceRoot };
  context.subscriptions.push({
    dispose: () => {
      if (selfWindow.current?.windowId === routes.windowId) selfWindow.current = undefined;
    },
  });
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) routes.claim();
    }),
  );
  return { routes, recoverPendingReplies: createPendingReplyRecovery(replyLifecycle) };
}
