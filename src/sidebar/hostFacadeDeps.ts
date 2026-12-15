/**
 * What `ForgeHostFacade` forwards to: the shape of the collaborators it is
 * built on, kept apart from the facade class so that file stays about behaviour
 * rather than about a 52-entry list of function types. Every entry here is
 * supplied by `createSidebarHostFacade` from a collaborator `wireSidebar`
 * already built — this is construction, not policy.
 *
 * The list is declared as one small interface per role, in the order the
 * facade's role interfaces (`hostFacadeRoles.ts`) are declared, and
 * `SidebarHostFacadeDeps` is their union. That keeps a 50-member bag from
 * becoming the type of every seam: a caller that needs only the questions can
 * name `HostApprovalsAndQuestionsDeps`, and the guard in
 * `test/unit/DepsBagSize.test.ts` caps each role bag rather than the whole.
 * A member that serves two roles sits under the one whose facade method reads
 * it; where a read backs several, the comment says so.
 */
import type { AttachmentData } from './messageBridge';
import type { ConversationRuntime } from './conversation/sessionTypes';
import type { ForgeRequestOutcome } from './turn/turnOutcome';
import type {
  CompactionEvent,
  CompactionOutcome,
  CompactionTrigger,
} from './compaction/CompactionService';
import type { HostActivityEvent, HostActivityListener } from './HostActivity';
import type { RequestChainStatus } from './RequestChainLifecycle';
import type { ToolApprovalRequestEvent, ToolApprovalSink } from './approval/ToolApprovalService';
import type { AgentProgressEvent } from './turn/AgentProgress';
import type { BackendProcess } from '../system/SystemReport';
import type { AgentLink, AgentSender, AgentKind } from '../agentMesh/links/chatAgentLinks';
import type {
  InboundAgentSelection,
  InboundAgentTarget,
  InboundChatRoomCheck,
} from '../agentMesh/links/inboundAgentRouting';
import type { AskAgentRequest, AskAgentResult } from '../agentMesh/links/askAgentService';
import type { StructuredAnswer } from '../util/questionAnswers';
import type { UserQuestionSink } from './UserQuestionService';
import type { UserNotificationSink } from './UserNotificationService';
import type { RecoveryReplyRoute } from '../agentMesh/links/pendingAgentReplies';

/** The ask-agent call a facade exposes, with its two progress callbacks. */
export type AskAgentFacadeHandler = (
  conversationId: string,
  request: AskAgentRequest,
  signal: AbortSignal,
  onSessionLinked?: (link: AgentLink) => void,
  onAccepted?: (link: AgentLink) => void,
) => Promise<AskAgentResult>;

/** What a send that arrived from outside the webview may carry with its prompt.
 *  `origin` and `onStarted` are the two the agent bus needs: a bus prompt is
 *  machine-authored, so a failed start must not paste it back into the owner's
 *  composer, and `onStarted` — which fires only after the prompt was committed
 *  and the turn began — is the one accurate admission proof a sender can be
 *  given. Both are `UserPromptOptions` fields; the facade forwards them as is. */
export interface FacadeSendOptions {
  remoteRequestId?: string;
  sender?: import('../agentMesh/links/chatAgentLinks').AgentSenderMetadata;
  origin?: import('../agent/MidTurnInbox').MidTurnTellOrigin;
  onStarted?: () => void;
}

/** HostConversations — opening, finding and naming chats.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostConversationsDeps {
  createConversation: (options: {
    activate?: boolean;
    openedBy?: string;
    /** `telegram` only, stamped by the three Telegram create sites; a resumed chat or a
     *  `/chat` pick passes none (`sidebarFacadeWiring.ts`). */
    originChannel?: import('../remote/remoteInboundSchema').RemoteOriginChannel | undefined;
    /** `false` only: skip the Clanker inheritance from `openedBy` for this chat
     *  (`sidebarFacadeWiring.ts`). See `ForgeHostFacade.createConversation`. */
    clanker?: false;
    workFolder?: string;
  }) => ConversationRuntime | undefined;
  restoreConversation: (
    conversationId: string,
    options: { activate?: boolean },
  ) => ConversationRuntime | undefined;
  /** Counts per reason a slot cannot be freed; empty when a slot can be. */
  capBlockers: (options?: { activate?: boolean }) => string[];
  setConversationModel: (conversationId: string, modelName: string | null) => boolean;
  applyAutoTitle?: (conversationId: string, title: string) => boolean;
}

/** HostSending — putting prompts in and taking them out.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostSendingDeps {
  send: (
    conversationId: string,
    text: string,
    attachments?: AttachmentData[],
    options?: FacadeSendOptions,
  ) => Promise<ForgeRequestOutcome>;
  runContactPrompt?: (
    text: string,
    systemPromptText: string,
    options?: { web?: boolean },
  ) => Promise<string>;
  cancelContactPrompts?: () => void;
  cancel: (conversationId: string, reason?: string) => Promise<void>;
  interrupt: (conversationId: string) => Promise<void>;
  queueIntent: (conversationId: string) => void;
}

/** HostApprovalsAndQuestions — the tool-approval and agent-question gates.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostApprovalsAndQuestionsDeps {
  addApprovalSink: (sink: ToolApprovalSink) => { dispose(): void };
  pendingApprovalForConversation: (conversationId: string) => ToolApprovalRequestEvent | undefined;
  hasPendingQuestion: (conversationId: string) => boolean;
  resolveApproval: (
    id: string,
    decision: import('./approval/approvalMessages').ApprovalDecision,
    source: import('./approval/approvalMessages').ApprovalAnswerSource,
  ) => void;
  resetApprovals?: (conversationId: string) => Promise<boolean>;
  addQuestionSink: (sink: UserQuestionSink) => { dispose(): void };
  answerQuestion: (id: string, text: string) => boolean;
  answerQuestionStructured: (id: string, answer: StructuredAnswer) => boolean;
  skipQuestion: (id: string) => boolean;
  dismissQuestion: (id: string) => boolean;
}

/** HostAgentRouting — inbound routing and the CLI agent links.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostAgentRoutingDeps {
  routeInboundAgent: (
    sender: AgentSender,
    selection: InboundAgentSelection,
    requireRoom?: InboundChatRoomCheck,
  ) => Promise<InboundAgentTarget>;
  getAgentLink: (conversationId: string, kind: AgentKind) => AgentLink | undefined;
  setRecoveryReplyRoute: (conversationId: string, route: RecoveryReplyRoute | undefined) => boolean;
  askAgent: AskAgentFacadeHandler;
}

/** HostModels — the model slots and the processes behind them.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostModelsDeps {
  unloadModels: () => Promise<void>;
  unloadConversationModel: (
    conversationId: string,
  ) => Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  restartModel: (modelName: string) => Promise<void>;
  backendProcesses?: () => readonly BackendProcess[];
}

/** HostContext — one chat's context room, compaction and Clanker gate.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostContextDeps {
  contextBudget: (conversationId: string) => { used: number; max: number } | undefined;
  contextBreakdown?: (
    conversationId: string,
  ) => { instructions: number; tools: number; conversation: number } | undefined;
  compact: (
    conversationId: string,
    options?: {
      trigger?: CompactionTrigger;
      remoteOrigin?: { channel: string; chatId: string };
    },
  ) => Promise<CompactionOutcome>;
  onCompactionEvent?: (listener: (event: CompactionEvent) => void) => { dispose(): void };
  clankerMode: (conversationId: string) => boolean;
  setClankerMode: (conversationId: string, on: boolean) => void;
}

/** HostActivity — notices, the status snapshot and the outward streams.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface HostActivityDeps {
  showConversationNotice: (conversationId: string, message: string) => void;
  /** Save a status row on the conversation itself and sync it, so it survives a
   *  reload with no remote transport subscribed. False when the chat is not here. */
  recordConversationNotice: (conversationId: string, message: string) => boolean;
  /** The `status()` snapshot's inputs. `getOpenConversations` and
   *  `getArchivedConversations` back `getConversation` and `recentExchanges` too. */
  getPendingApproval: () => ToolApprovalRequestEvent | undefined;
  getActiveConversationId: () => string;
  getOpenConversations: () => ConversationRuntime[];
  getArchivedConversations?: () => ConversationRuntime[];
  getRequestChains: () => RequestChainStatus[];
  getStreamingConversationIds: () => ReadonlySet<string>;
  getModelDemandConversationIds: () => ReadonlySet<string>;
  getSessionActiveMs: (conversation: ConversationRuntime) => number;
  onHostActivity?: (listener: HostActivityListener) => { dispose(): void };
  emitHostActivity?: (event: HostActivityEvent) => void;
  hostActivityListenerCount?: () => number;
  onUserNotification?: (sink: UserNotificationSink) => { dispose(): void };
  setReachProbe?: (probe: (conversationId: string) => number) => { dispose(): void };
  /**
   * Takes this turn's speed line for a conversation, once, or undefined. The
   * turn runner sums that turn's own server timings; asking twice gets
   * undefined the second time, so one turn's speed reaches a phone at most once.
   */
  takeTurnSpeedLine?: (conversationId: string) => string | undefined;
  onAgentProgress: (listener: (event: AgentProgressEvent) => void) => { dispose(): void };
}

export interface SidebarHostFacadeDeps
  extends
    HostConversationsDeps,
    HostSendingDeps,
    HostApprovalsAndQuestionsDeps,
    HostAgentRoutingDeps,
    HostModelsDeps,
    HostContextDeps,
    HostActivityDeps {}
