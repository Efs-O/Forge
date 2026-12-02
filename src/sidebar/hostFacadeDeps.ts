/**
 * What `SidebarHostFacade` forwards to: the shape of the collaborators it is
 * built on, kept apart from the facade class so that file stays about behaviour
 * rather than about a 76-line list of function types. Every entry here is
 * supplied by `createSidebarHostFacade` from a collaborator `wireSidebar`
 * already built — this is construction, not policy.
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
import type { AgentLink, AgentSender, BusSenderKind } from '../agentMesh/links/chatAgentLinks';
import type {
  InboundAgentSelection,
  InboundAgentTarget,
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

export interface SidebarHostFacadeDeps {
  createConversation: (options: {
    activate?: boolean;
    openedBy?: string;
    /** `false` only: skip the Clanker inheritance from `openedBy` for this chat
     *  (`sidebarFacadeWiring.ts`). See `ForgeHostFacade.createConversation`. */
    clanker?: false;
    workFolder?: string;
  }) => ConversationRuntime | undefined;
  restoreConversation: (
    conversationId: string,
    options: { activate?: boolean },
  ) => ConversationRuntime | undefined;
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
  getPendingApproval: () => ToolApprovalRequestEvent | undefined;
  getActiveConversationId: () => string;
  getOpenConversations: () => ConversationRuntime[];
  getArchivedConversations?: () => ConversationRuntime[];
  getRequestChains: () => RequestChainStatus[];
  getStreamingConversationIds: () => ReadonlySet<string>;
  getModelDemandConversationIds: () => ReadonlySet<string>;
  getSessionActiveMs: (conversation: ConversationRuntime) => number;
  /** Counts per reason a slot cannot be freed; empty when a slot can be. */
  capBlockers: (options?: { activate?: boolean }) => string[];
  routeInboundAgent: (
    sender: AgentSender,
    selection: InboundAgentSelection,
  ) => Promise<InboundAgentTarget>;
  getAgentLink: (conversationId: string, kind: BusSenderKind) => AgentLink | undefined;
  setRecoveryReplyRoute: (conversationId: string, route: RecoveryReplyRoute | undefined) => boolean;
  askAgent: AskAgentFacadeHandler;
  showConversationNotice: (conversationId: string, message: string) => void;
  /** Save a status row on the conversation itself and sync it, so it survives a
   *  reload with no remote transport subscribed. False when the chat is not here. */
  recordConversationNotice: (conversationId: string, message: string) => boolean;
  clankerMode: (conversationId: string) => boolean;
  setClankerMode: (conversationId: string, on: boolean) => void;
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
  setConversationModel: (conversationId: string, modelName: string | null) => boolean;
  unloadModels: () => Promise<void>;
  unloadConversationModel: (
    conversationId: string,
  ) => Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  restartModel: (modelName: string) => Promise<void>;
  backendProcesses?: () => readonly BackendProcess[];
  onCompactionEvent?: (listener: (event: CompactionEvent) => void) => { dispose(): void };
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
  applyAutoTitle?: (conversationId: string, title: string) => boolean;
}
