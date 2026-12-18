/** Production agent-route dependencies, shared with contract tests. */

import * as path from 'path';
import { windowWorkspaceRoot as getWindowWorkspaceRoot } from '../util/WorkspacePaths';
import { busPaths } from '../agentMesh/bus/agentBus';
import { AgentBoardStore, agentBoardKey } from '../agentMesh/board/agentBoardStore';
import {
  createBoardCliWaker,
  findRecordedSessionInFacade,
} from '../agentMesh/board/agentBoardCliWake';
import type { AgentInbox } from '../agentMesh/bus/agentInbox';
import { BUS_TARGET_SCAN, senderConversation } from '../agentMesh/bus/busTarget';
import { renderBusStatus, renderBusView, renderQueuedStatus } from '../agentMesh/bus/busStatusView';
import type { BusTurnWatch } from '../agentMesh/bus/busTurnWatch';
import { waitingVerdictsForSession } from '../agentMesh/state/verdictArtifact';
import type { ForgeConfig } from '../config/types';
import { makeAgentToAgentRelay, makeAgentToAgentSteer } from '../agentMesh/links/agentToAgentRelay';
import { chatNotOpenHereMessage } from '../agentMesh/links/inboundAgentRouting';
import { recordAcceptedInboundReply } from '../agentMesh/links/agentReplyLifecycle';
import { isAskAgentRunning, type AskAgentRuntime } from '../agentMesh/links/askAgentService';
import { agentKindSchema, type AgentSender } from '../agentMesh/links/chatAgentLinks';
import { findSessionChatIn } from '../agentMesh/links/chatAgentLinks';
import { PendingAgentReplies } from '../agentMesh/links/pendingAgentReplies';
import type { AgentRoutesDeps } from '../backend/agentRoutesDeps';
import { makeNotifyOwner } from '../backend/agentNotifyRoute';
import { defaultOutboxDir } from '../jobs/JobOutbox';
import type { ChatsReport } from '../backend/agentChatReadRoute';
import { chatRefs, closedChatRefs } from '../tools/chatMessageResolver';
import { validateBusSenderName } from '../backend/agentSenderParsing';
import type { RemoteRuntime } from '../remote/RemoteRuntime';
import { executeWindowReloadCommand } from './windowReload';
import { MAX_VIEW_COUNT, parseViewCount } from '../remote/RemoteTranscriptView';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import { capacityBlockers } from './agentBusCapacity';
import type { SelfWindow } from '../agentMesh/bus/selfWindow';
import {
  busModelIds,
  exchangeConversationFromLedger,
  interruptForgeForSender,
  openBusChat,
  armBusChat,
  resolveBusMessageTarget,
  steerBlockReason,
  stopForgeForSender,
} from './agentBusSubmission';

/** Everything the production route set needs from the window, as one host
 *  object, so the test can hand the same shape with fakes in it. */
export interface AgentRouteDepsHosts {
  /** Resolved per call: the sidebar is lazy, and activation may start the
   *  control server before its provider exists. */
  getFacade(): ForgeHostFacade;
  getConfig(): ForgeConfig;
  workspaceRoot: string;
  /** The profile the bus folder lives under. Production leaves this unset (the
   *  real home); a test names a temporary one so the routes it exercises write
   *  their verdicts and pending replies there instead of into the operator's
   *  `~/.forge`. */
  home?: string;
  inbox: Pick<
    AgentInbox,
    'accept' | 'cancel' | 'release' | 'isQueued' | 'pendingFrom' | 'queuedTargetConversation'
  >;
  watch: BusTurnWatch;
  pendingReplies: PendingAgentReplies;
  askRuntime: AskAgentRuntime;
  getRemoteRuntime(): RemoteRuntime | undefined;
  rememberClaudeReopen?: (sessionId: string) => Promise<void>;
  reloadWindow?(): Promise<void>;
  isFocused(): boolean;
  deliverBoardWake?: (conversationId: string, text: string) => Promise<void>;
  /** This window's bus address, for counting the peer windows' running chats. */
  getSelfWindow?: () => SelfWindow | undefined;
}

/** The window's own link holder for a session id, proven against the facade —
 *  the session index is process-wide and a session may now hold several chats,
 *  so the current one can belong to another window: newest first, but only a
 *  chat this window really holds, which is what `findSessionChatIn` does. */
function linkedAgentOwner(
  getFacade: () => ForgeHostFacade,
  sender: AgentSender,
): string | undefined {
  return findSessionChatIn(sender.sessionId, sender.kind, (id, kind) =>
    getFacade().getAgentLink(id, kind),
  );
}

function resolveReadTarget(
  hosts: AgentRouteDepsHosts,
  from: string,
  sender?: AgentSender,
  conversationId?: string,
  requireOwnLink = false,
) {
  const { getFacade, home, inbox, watch } = hosts;
  const facade = getFacade();
  watch.attach(facade);
  const status = facade.status();
  if (conversationId !== undefined) {
    // `--to <id>` names a chat outright instead of asking which chat this
    // session last addressed. The chat has to be open in this window, and a
    // caller that gives an id but no session identity has nothing to check
    // the id against, so it is refused. `requireOwnLink` decides the rest:
    // reads (status/view/wait) reach any open chat in the window, while
    // send-file keeps its link — the file goes out through the sender's own
    // session, so the named chat has to be tied to it (docs/plans/
    // AGENT_ADDRESS_BY_NAME_PLAN.md, B2).
    const conversation = status.conversations.find((item) => item.id === conversationId);
    if (!conversation || conversation.archived) {
      const owner = exchangeConversationFromLedger(conversationId, busPaths(home).root);
      return {
        ok: false as const,
        status: 404 as const,
        error: owner
          ? `"${conversationId}" is an exchange id, not a chat id: its chat is --to ${owner}`
          : chatNotOpenHereMessage(conversationId),
      };
    }
    const link = sender ? facade.getAgentLink(conversationId, sender.kind) : undefined;
    if (!sender || (requireOwnLink && link?.sessionId !== sender.sessionId)) {
      return {
        ok: false as const,
        status: 404 as const,
        error: `Forge chat "${conversationId}" is not linked to ${from}'s session`,
      };
    }
    return { ok: true as const, facade, status, id: conversationId, conversation };
  }
  const kind = agentKindSchema.safeParse(from.trim().toLowerCase());
  const linkedId = sender ? linkedAgentOwner(getFacade, sender) : undefined;
  const id =
    linkedId ??
    senderConversation(
      from,
      status,
      (cid) => facade.recentExchanges(cid, BUS_TARGET_SCAN),
      kind.success
        ? (cid) => {
            const link = facade.getAgentLink(cid, kind.data);
            return link !== undefined && (!sender || link.sessionId === sender.sessionId);
          }
        : undefined,
    ) ??
    // F3: an accepted message is not an exchange yet, so until it starts the
    // inbox itself is the only record of the chat its sender's message was
    // routed into. Without this a sender's first message — the one that
    // earned the 202 it is waiting on — had no chat to read.
    inbox.queuedTargetConversation(from);
  if (id === undefined) {
    return {
      ok: false as const,
      status: 404 as const,
      error: `no chat holds a message from "${from}": send one with forge.sh say first`,
    };
  }
  const conversation = status.conversations.find((item) => item.id === id);
  if (conversation === undefined) {
    return {
      ok: false as const,
      status: 404 as const,
      error: `the chat for "${from}" is no longer open`,
    };
  }
  return { ok: true as const, facade, status, id, conversation };
}

function prepareReloadRoute(
  hosts: AgentRouteDepsHosts,
  from: string,
  conversationId: string | undefined,
  force: boolean,
) {
  const facade = hosts.getFacade();
  const target = resolveBusMessageTarget(
    facade,
    from,
    conversationId === undefined ? {} : { conversationId },
    (id) => exchangeConversationFromLedger(id, busPaths(hosts.home).root),
  );
  if (!target.ok) return target;
  const status = facade.status();
  const running = new Set(status.streamingConversationIds);
  const runningTitles = status.conversations
    .filter((conversation) => running.has(conversation.id))
    .map((conversation) => conversation.title);
  if (runningTitles.length > 0 && !force) {
    return {
      ok: false as const,
      status: 409,
      error:
        `forge.sh: that window has running turns: ${runningTitles.join(', ')}. ` +
        'Run reload again with --force to reload anyway.',
    };
  }
  return {
    ok: true as const,
    workspaceFolderName: path.win32.basename(hosts.workspaceRoot.replace(/[\\/]+$/u, '')),
  };
}

/** `running` when the chat itself is mid-turn, `busy` when it is waiting on an
 *  agent it asked, else `idle`. The column read only the ask before, so a chat
 *  an hour into its own turn showed `idle`, and a lane about to run full CI
 *  skipped holding it. */
function whoActivity(conversationId: string, streaming: ReadonlySet<string>): string {
  if (streaming.has(conversationId)) return 'running';
  return isAskAgentRunning(conversationId) ? 'busy' : 'idle';
}

/** One row per open chat: one per kind it is linked to, or a single `unlinked`
 *  row when it holds no link at all. The unlinked row exists because a lane
 *  the owner starts by hand has no agent session, and a `who` that emitted
 *  only linked rows showed it as absent: on 2026-12-18 a supervisor read an
 *  idle-only list and concluded no chat was running while two owner-started
 *  lanes were mid-turn. `status().conversations` carries archived chats, and
 *  `who` answers about what is open, so they get no row of either kind.
 *  Exported for `test/unit/AgentWhoReport.test.ts`, which pins both kinds. */
export function buildWhoReport(facade: ForgeHostFacade) {
  const status = facade.status();
  const streaming = new Set(status.streamingConversationIds);
  return status.conversations.flatMap((conversation) => {
    if (conversation.archived) return [];
    const activity = whoActivity(conversation.id, streaming);
    const linkedRows = agentKindSchema.options.flatMap((kind) => {
      const linked = facade.getAgentLink(conversation.id, kind);
      return linked
        ? [
            {
              session: `${kind} · ${linked.title}`,
              attachment: 'linked',
              activity,
              detail: conversation.title,
            },
          ]
        : [];
    });
    return linkedRows.length > 0
      ? linkedRows
      : [
          {
            session: `forge · ${conversation.title}`,
            attachment: 'unlinked',
            activity,
            detail: conversation.title,
          },
        ];
  });
}

function buildBusStatusRoute(
  hosts: AgentRouteDepsHosts,
  from: string,
  sender?: AgentSender,
  conversationId?: string,
) {
  const target = resolveReadTarget(hosts, from, sender, conversationId);
  if (!target.ok) {
    // F3: the message is accepted and queued and has no open chat to show
    // yet (`--new` opens its own when it runs), so answer 200 with the
    // queue instead of the 404 that made `forge.sh wait` exit 1 on a queue
    // it had just been told existed. Only for a sender with no chat named:
    // the queue says nothing about the specific chat an explicit `--to`
    // asked for, so that request keeps its 404.
    if (conversationId === undefined) {
      const queued = hosts.inbox.pendingFrom(from);
      if (queued > 0) return { ok: true as const, text: renderQueuedStatus(queued) };
    }
    return target;
  }
  const approval = target.facade.pendingApprovalForConversation(target.id);
  const waiting = approval
    ? {
        kind: 'approval' as const,
        toolName: approval.toolName,
        ownerOnly: approval.waitingForOwner === true,
      }
    : target.facade.hasPendingQuestion(target.id)
      ? { kind: 'question' as const }
      : undefined;
  return {
    ok: true as const,
    text: renderBusStatus({
      conversation: target.conversation,
      streaming: target.status.streamingConversationIds.includes(target.id),
      queuedFromSender: hosts.inbox.pendingFrom(from),
      budget: target.facade.contextBudget(target.id),
      turn: hosts.watch.snapshot(target.id),
      watchAttached: hosts.watch.attached,
      now: Date.now(),
      ...(waiting ? { waiting } : {}),
    }),
  };
}

function buildBusViewRoute(
  hosts: AgentRouteDepsHosts,
  from: string,
  count: string | undefined,
  sender?: AgentSender,
  conversationId?: string,
) {
  const target = resolveReadTarget(hosts, from, sender, conversationId);
  if (!target.ok) return target;
  const requested = parseViewCount(count);
  if (requested.kind === 'invalid') {
    return { ok: false as const, status: 400 as const, error: `count must be 1-${MAX_VIEW_COUNT}` };
  }
  return {
    ok: true as const,
    text: renderBusView(target.facade.recentExchanges(target.id, requested.count), {
      clamped: requested.clamped,
      streaming: target.status.streamingConversationIds.includes(target.id),
    }),
  };
}

function buildChatsReport(hosts: AgentRouteDepsHosts, windowId: string): ChatsReport {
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

function buildPeerViewReport(
  hosts: AgentRouteDepsHosts,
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

async function sendBusFileRoute(
  hosts: AgentRouteDepsHosts,
  from: string,
  sender: AgentSender,
  conversationId: string,
  filePath: string,
  caption: string,
) {
  // The chat is named, so it is checked against the sender's own session
  // link — not against "the chat this sender last wrote to", which is a
  // different chat the moment the session holds two of them. send-file keeps
  // that check (case 17 of docs/plans/AGENT_ADDRESS_BY_NAME_PLAN.md); the
  // status/view/wait reads above pass the default and reach any open chat.
  const target = resolveReadTarget(hosts, from, sender, conversationId, true);
  if (!target.ok) return { kind: 'refused' as const, error: target.error };
  const runtime = hosts.getRemoteRuntime();
  if (!runtime) {
    return {
      kind: 'refused' as const,
      error: 'The active remote runtime is not available in this VS Code window.',
    };
  }
  return runtime.sendFileToConversation(conversationId, filePath, caption);
}

function dropRecoveryReplyRouteFor(facade: ForgeHostFacade, conversationId: string): void {
  if (!facade.getConversation(conversationId)?.recoveryReplyRoute) return;
  facade.setRecoveryReplyRoute(conversationId, undefined);
  facade.showConversationNotice(
    conversationId,
    'A newer agent message arrived in this chat, so its later replies go to the newer sender.',
  );
}

function buildBusInspectionRoutes(hosts: AgentRouteDepsHosts) {
  const { getFacade, getConfig, home, getRemoteRuntime } = hosts;
  const busRoot = () => busPaths(home).root;
  const view: AgentRoutesDeps['view'] = (from, count, sender, conversationId) =>
    buildBusViewRoute(hosts, from, count, sender, conversationId);
  const sendFile: AgentRoutesDeps['sendFile'] = (from, sender, conversationId, filePath, caption) =>
    sendBusFileRoute(hosts, from, sender, conversationId, filePath, caption);
  const remoteSession: AgentRoutesDeps['remoteSession'] = async (
    from,
    sessionId,
    id,
    action,
    text,
  ) => {
    const runtime = getRemoteRuntime();
    return runtime
      ? runtime.remoteSessionAction(from, sessionId, id, action, text)
      : { kind: 'refused' as const, error: 'the remote runtime is unavailable' };
  };
  return {
    who: () => buildWhoReport(getFacade()),
    status: (from: string, sender?: AgentSender, conversationId?: string) =>
      buildBusStatusRoute(hosts, from, sender, conversationId),
    view,
    // `GET /agent/chats`: which chats this window holds, for a chat in another
    // window that has to address one by id. Built from the same two functions
    // the `message_chat` tool builds its own list from, so "which chats are
    // open, and which of them are running" has one answer in this window rather
    // than two that can drift. No `#N` — a peer that guessed a tab number would
    // steer whoever happened to hold it.
    chats: (windowId: string) => buildChatsReport(hosts, windowId),
    // `GET /agent/peer-view`: one chat's transcript for a window that has
    // nothing but the token and the chat's id. Read-only by construction —
    // `status()` and the transcript, with no `watch.attach`, no restore and no
    // model load, so a neighbour reading a chat cannot move the owner's tab or
    // wake an engine behind their back.
    peerView: (conversationId: string, count: number, windowId: string) =>
      buildPeerViewReport(hosts, conversationId, count, windowId),
    sendFile,
    remoteSession,
    notifyOwner: makeNotifyOwner(getConfig, defaultOutboxDir(home)),
    // The answers this session has not seen live, so every response its own
    // request produces can name them (`agentWaitingVerdicts.ts` owns the wire
    // form, `forge.sh` owns the sentence). Titles come from this window's chat
    // list: the exchange records the chat's id, and an id is no use to a reader.
    waitingVerdicts: (senderSessionId: string) =>
      waitingVerdictsForSession(
        busRoot(),
        senderSessionId,
        Date.now(),
        (conversationId) =>
          getFacade()
            .status()
            .conversations.find((conversation) => conversation.id === conversationId)?.title,
      ),
  };
}

/** The production dependency set. Every route `forge.sh` advertises must be
 *  reachable through what this returns; `test/unit/AgentRoutesVerbContract.test.ts`
 *  is the gate that says so. */
export function buildAgentRouteDeps(hosts: AgentRouteDepsHosts): AgentRoutesDeps {
  const {
    getFacade,
    getConfig,
    workspaceRoot,
    home,
    inbox,
    pendingReplies,
    askRuntime,
    rememberClaudeReopen,
    isFocused,
  } = hosts;
  const busAt = () => busPaths(home);
  const wakeCliBoard = createBoardCliWaker({
    runtime: askRuntime,
    getConfig,
    getWorkspaceRoot: () => workspaceRoot,
    findRecordedSession: (agent, sessionId) =>
      findRecordedSessionInFacade(getFacade(), agent, sessionId),
  });
  return {
    agentBusEnabled: () => getConfig().agent_bus?.enabled === true,
    deliverBoardWake: (conversationId, text) =>
      hosts.deliverBoardWake?.(conversationId, text) ??
      Promise.reject(new Error('chat delivery is unavailable')),
    chatClosed: (conversationId) =>
      getFacade()
        .status()
        .conversations.some(
          (conversation) => conversation.id === conversationId && conversation.archived,
        ),
    board: {
      forRoot: async (root: string) => {
        const key = await agentBoardKey(root);
        return new AgentBoardStore({ root: busAt().root, board: key });
      },
      wakeCli: wakeCliBoard,
    },
    paths: busAt,
    inbox,
    pendingReplies,
    workspaceRoot,
    windowWorkspaceRoot: getWindowWorkspaceRoot,
    recordPendingAccepted: (record) => recordAcceptedInboundReply(busAt().root, record),
    isChatBusy: (conversationId) =>
      getFacade().status().streamingConversationIds.includes(conversationId),
    holdsLink: (sender) => linkedAgentOwner(getFacade, sender) !== undefined,
    holdsChat: (conversationId) =>
      getFacade()
        .status()
        .conversations.some(
          (conversation) => conversation.id === conversationId && !conversation.archived,
        ),
    resolveInboundAgent: (sender, selection, requireRoom) =>
      getFacade().routeInboundAgent(sender, selection, requireRoom),
    showAlsoLinkedNotice: (conversationId, message) =>
      getFacade().recordConversationNotice(conversationId, message),
    dropRecoveryReplyRoute: (conversationId) =>
      dropRecoveryReplyRouteFor(getFacade(), conversationId),
    isFocused,
    configuredModels: () => busModelIds(getConfig()),
    // A sender that is not an agent session is validated by the rule the bus
    // already applies to it: the name shape. Nothing more was ever asked of a
    // plain `from` — `say` accepts exactly these names — and each verdict route
    // authorizes the reader against the sender its exchange recorded, so a
    // well-formed but unrelated name still gets 404, never someone else's
    // verdict. Supplying it here is what registers those two routes.
    validateFrom: validateBusSenderName,
    relayAgent: makeAgentToAgentRelay(getFacade, busAt().root, workspaceRoot, askRuntime),
    // F2: `forge.sh steer <name> <agent>` had no handler in any window, so every
    // agent steer answered `no relay available to deliver to "<agent>"` while
    // steering Forge worked. The steer withdraws this chat's in-flight request
    // to that agent and runs its own text as the next relay.
    steer: makeAgentToAgentSteer(getFacade, busAt().root, workspaceRoot, askRuntime),
    validateAgentSender: (sender) =>
      linkedAgentOwner(getFacade, sender)
        ? { ok: true }
        : { ok: false, error: 'sender session is not linked to an open Forge chat' },
    // F-06: a `priority=steer` message interrupts the recipient's active turn.
    // §6: a steer to Forge itself interrupts Forge's running turn. It is the
    // last steer left since Telegram `/steer` was removed (MID_TURN_TELL
    // Phase 4). An idle chat has nothing to interrupt.
    resolveChatTarget: (from, selection) =>
      resolveBusMessageTarget(getFacade(), from, selection, (id) =>
        exchangeConversationFromLedger(id, busAt().root),
      ),
    recordPeerWriter: (conversationId, writer) => {
      const conversation = getFacade().getConversation(conversationId);
      if (conversation) conversation.latestPeerWriter = writer;
    },
    interruptForge: async (from, conversationId, expectedEpoch) =>
      interruptForgeForSender(getFacade(), from, conversationId, expectedEpoch),
    // A steer is refused before its message is queued, because a queued message
    // cannot always be withdrawn: the drain may start it in the same tick the
    // route answers in. The chat is named here, so the card and the chain are
    // read for that chat alone.
    steerGuard: (conversationId, title, expectedEpoch) =>
      conversationId === undefined
        ? undefined
        : steerBlockReason(getFacade(), conversationId, title ?? conversationId, expectedEpoch),
    stopForge: async (from, conversationId) =>
      stopForgeForSender(getFacade(), from, conversationId),
    prepareReload: (from, conversationId, force) =>
      prepareReloadRoute(hosts, from, conversationId, force),
    ...(rememberClaudeReopen ? { rememberClaudeReopen } : {}),
    reloadWindow: hosts.reloadWindow ?? executeWindowReloadCommand,
    // The one capacity pre-flight both gates share: a `--new` needs a tab to
    // exist, and any of these actions needs a model server with a free serving
    // slot. See `agentBusCapacity.ts`.
    chatCapBlockers: (options) => capacityBlockers(hosts, options),
    // A `--new` opens its chat here, so the 202 can name it and a pin failure
    // can be answered 409 with that id. Same `openBusChat` the drain calls, so
    // a bus `--new` and a `message_chat new` cannot race each other's pin.
    openBusChat: (options) => openBusChat(getFacade(), options),
    // A sender's `--new` opens its chat through the agent-link path, not through
    // `openBusChat` above, so it arms Clanker here.
    armBusChat: (conversationId, sender) => armBusChat(getFacade(), conversationId, sender),
    ...buildBusInspectionRoutes(hosts),
  };
}
