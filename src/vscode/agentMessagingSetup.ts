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
export { submitBusMessage } from './agentBusSubmission';
import { BusTurnWatch } from '../agentMesh/bus/busTurnWatch';
import type { RemoteRuntime } from '../remote/RemoteRuntime';
import { PendingAgentReplies } from '../agentMesh/links/pendingAgentReplies';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import type { AskAgentRuntime } from '../agentMesh/links/askAgentService';
import { makeAgentReplyLifecycle } from '../agentMesh/links/agentReplyLifecycle';
import { backgroundExecutionManager } from '../tools/BackgroundExecutionManager';
import { abortInFlightRelays } from '../agentMesh/links/agentToAgentRelay';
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
            ...(options?.sender ? { suppressProgress: true } : {}),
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

/** Mount inbox and agent messaging; defer sidebar-dependent recovery until the provider is available. */
export function setupAgentMessaging(
  context: vscode.ExtensionContext,
  getSidebar: () => {
    getHostFacade(): ForgeHostFacade;
    readonly tellDrain: MidTurnTellDrain;
    deliverChatMessage: SidebarPromptRouter['deliverChatMessage'];
  },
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
  // The exchange log's compaction lost its caller when the alias layer's
  // maintenance service was deleted (538f0de8), and nothing has run it since:
  // the log only grows, every bus read re-parses it, and an exchange that never
  // finishes never gets its M8 `timeout` row. One pass at activation, then on a
  // timer; `compact` takes the interprocess lock, so two windows never rewrite
  // at once, and a failed pass is logged rather than silent.
  const runMaintenance = (): void => {
    void runMeshMaintenance(paths.root).catch((error: unknown) => {
      log.error(`[agentMessagingSetup] mesh maintenance failed: ${String(error)}`);
    });
  };
  runMaintenance();
  const maintenanceTimer = setInterval(runMaintenance, MESH_MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();
  context.subscriptions.push({ dispose: () => clearInterval(maintenanceTimer) });
  const pendingReplies = new PendingAgentReplies(busPaths().root);
  const askRuntime: AskAgentRuntime = makeAskAgentRuntime({ getConfig });
  const replyLifecycle = makeAgentReplyLifecycle({
    root: busPaths().root,
    workspaceRoot,
    pending: pendingReplies,
    runtime: askRuntime,
    getFacade: () => getSidebar().getHostFacade(),
    // The chat's own still-running jobs decide whether a settled bus turn keeps
    // a route for the answer its exit notice wakes. Injected here, because the
    // manager is this window's singleton and `src/agentMesh/links` imports none.
    hasRunningBackgroundJobs: (conversationId) =>
      backgroundExecutionManager.listRunningForConversation(conversationId).length > 0,
    showWarning: (message) => {
      void vscode.window.showWarningMessage(message);
    },
  });
  const watch = new BusTurnWatch();
  const inbox = new AgentInbox({
    isBusy: (options?: InboxMessageOptions) => {
      if (options?.newChat) return false;
      const facade = getSidebar().getHostFacade();
      registerTellSource(); // every queued message asks this first
      return facade
        .status()
        .streamingConversationIds.includes(
          busTarget(facade, options?.from, options?.targetConversationId),
        );
    },
    // The chat a queued message will run in, so messages for another chat can
    // start while it is mid-turn. Same resolution `isBusy` and `claimMidTurn`
    // use — `busTarget` owns it, and the inbox never guesses. A `--new` message
    // has no chat yet and creates its own, so it shares no line with anything.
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
    // F-08: a bus-started turn began — write its durable status file so a
    // crashed turn can be detected at the next window's startup.
    // F-08: a bus-started turn ended (success OR failure) — clear its status
    // file. The inbox calls this in a `finally`, so a normal finish never
    // leaves a stale "running" record; only a crash does, and the startup sweep
    // detects that.
    // §9 (P1): a bus-started turn just ended — successfully, or as a failure the
    // inbox is telling about. The sender gets one `finished`/`failed` line via
    // tell (which writes the board event), so there are no silent stalls. A
    // user-typed turn has no bus sender, so this never fires for it.
    ...replyLifecycle,
  });
  const claimedReplies = createAgentBusMidTurnReplies({
    inbox,
    getFacade: () => getSidebar().getHostFacade(),
    replyLifecycle,
  });
  // Let a chain that already claimed replies settle them even if this extension
  // context is disposed; process death drops the list and recover() finishes its records.
  subscribeConversationSettled(claimedReplies.settled);
  subscribeConversationSettled((conversationId, outcome) =>
    replyLifecycle.onConversationTurnFinished(conversationId, toBusTurnEnd(outcome)),
  );
  context.subscriptions.push(inbox);
  context.subscriptions.push(watch);
  // A relay this window started outlives the wiring that started it only as
  // long as its ask is still running: disposing the bus withdraws every relay
  // still in flight, which is what stops the CLI process Forge ran for it.
  context.subscriptions.push({ dispose: () => abortInFlightRelays() });
  // A chat that is mid-turn reads its waiting bus messages at the next
  // tool-round gap, the way Telegram and typed messages reach it. The sidebar
  // may not exist yet at activation, so the first busy check registers it.
  let tellSourceRegistered = false;
  const registerTellSource = (): void => {
    if (tellSourceRegistered) return;
    getSidebar().tellDrain.registerSource(
      'agent-bus',
      claimedReplies.source,
      (conversationId, callback) => {
        const facade = getSidebar().getHostFacade();
        return inbox.onClaimableMidTurnAdded(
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
    tellSourceRegistered = true;
  };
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
      rememberClaudeReopen: (sessionId) => rememberClaudeReopen(context.workspaceState, sessionId),
      isFocused: () => vscode.window.state.focused,
      deliverBoardWake: (conversationId, text) =>
        getSidebar()
          .deliverChatMessage(text, conversationId)
          .then((result) => {
            if (result.kind === 'refused') throw new Error(result.error);
          }),
    }),
    // Whether an inbound sender can be handed Forge's answer the moment its
    // turn ends, which is what the prompt's footer promises (finding 7).
    // Claude: only a session in this machine's registry — a chat opened by
    // `say --new` from another machine links a session id nothing here can
    // reach. Codex: yes, its reply is queued into the running thread. Copilot:
    // never, because Forge has no live transport to it at all.
    senderIsLive: (sender) =>
      sender.kind === 'claude' ? claudeSessionIsLive(sender.sessionId) : sender.kind === 'codex',
  });
  // This window's own address on the bus, for a chat that talks to a peer
  // window: the bus folder, this window's id, and the folder it is open on. The
  // id exists nowhere else, and the tool layer cannot reach this file.
  selfWindow.current = { busRoot: paths.root, windowId: routes.windowId, workspaceRoot };
  // Forget the address only if it is still the one this setup wrote: a reload
  // that activated before the old activation disposed must not clear the new
  // record.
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
  // The window's own recovery step, for the caller to run once its sidebar
  // exists. `recover()` already warns per record, so what this catch can still
  // see is a failure past that loop; a startup recovery that goes wrong is
  // never silent.
  const recoverPendingReplies = async (): Promise<void> => {
    try {
      await replyLifecycle.recover();
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Forge could not recover pending agent replies: ${String(error)}`,
      );
    }
    // Its own try, after the recovery above rather than inside it: an answer
    // waiting for a restarting session is a separate fact from the replies this
    // window was mid-way through, and a recovery that failed must not swallow
    // the announcement of the ones it never touched.
    try {
      await replyLifecycle.announceWaitingVerdicts();
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Forge could not announce the answers waiting for agent sessions: ${String(error)}`,
      );
    }
  };
  return { routes, recoverPendingReplies };
}
