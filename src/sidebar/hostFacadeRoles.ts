/**
 * The host facade's role interfaces: one per concern, so a consumer can name what
 * it actually drives instead of asking for all 47 members of `ForgeHostFacade`.
 *
 * `ForgeHostFacade` (in `ForgeHostFacade.ts`) is the intersection of these, and
 * `SidebarHostFacade` implements that, so the composition root is unchanged. A
 * transport that only reads `status()` types its seam as `HostActivity`: the
 * compiler then says what the module needs, and a facade member added for one
 * concern cannot silently become a dependency of another.
 *
 * Every member lives in exactly one role. The grouping mirrors
 * `SidebarHostFacadeDeps` (`hostFacadeDeps.ts`), which is ordered by the same
 * concerns.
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
import type { ToolApprovalRequestEvent, ToolApprovalSink } from './approval/ToolApprovalService';
import type { AgentProgressEvent } from './turn/AgentProgress';
import type { BackendProcess } from '../system/SystemReport';
import type { ForgeExchange } from './conversation/sessionProjections';
import type { AgentLink, AgentSender, AgentKind } from '../agentMesh/links/chatAgentLinks';
import type {
  InboundAgentSelection,
  InboundAgentTarget,
  InboundChatRoomCheck,
} from '../agentMesh/links/inboundAgentRouting';
import type { StructuredAnswer } from '../util/questionAnswers';
import type { RecoveryReplyRoute } from '../agentMesh/links/pendingAgentReplies';
import type { UserQuestionSink } from './UserQuestionService';
import type { UserNotificationSink } from './UserNotificationService';
import type { AskAgentFacadeHandler, FacadeSendOptions } from './hostFacadeDeps';
import type { ForgeConversationSummary, ForgeHostStatus } from './ForgeHostFacade';

/** Opening, finding and naming chats: the tab lifecycle, not what runs in them. */
export interface HostConversations {
  createConversation(options?: {
    activate?: boolean;
    openedBy?: string;
    /** `telegram` only, from the three Telegram create sites: the stamp the chat keeps
     *  for life, so the panel still reads it after the binding moves on. A resumed chat
     *  or a `/chat` pick passes none. */
    originChannel?: import('../remote/remoteInboundSchema').RemoteOriginChannel | undefined;
    /** Only ever `false`: open the new chat with Clanker OFF even when the chat
     *  that opened it has Clanker on. There is no `true` — turning Clanker on is
     *  the owner's (`/clanker`, the prompt, or an `ask_user` card they answer),
     *  so a tool can take the inherited flag away, never add it.
     *  (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` C4.) */
    clanker?: false;
    workFolder?: string;
  }): Promise<ForgeConversationSummary>;
  restoreConversation(
    conversationId: string,
    options?: { activate?: boolean },
  ): Promise<ForgeConversationSummary>;
  /** Why opening a new chat is blocked, by reason; `activate: false` matches background opens. */
  chatCapBlockers(options?: { activate?: boolean }): string[];
  /** The addressed chat record, including one held in the overflow archive. */
  getConversation(conversationId: string): ConversationRuntime | undefined;
  setConversationModel(conversationId: string, modelName: string | null): Promise<void>;
  /**
   * The last `limit` prompt/answer pairs of a conversation, oldest first.
   *
   * On the facade rather than reached for through `getOpenConversations()`:
   * this is the seam transports read the host through, and the one place that
   * already knows an archived conversation is still readable. Empty for a
   * conversation this window does not hold.
   */
  recentExchanges(conversationId: string, limit: number): ForgeExchange[];
  /** Renames a chat with a name the retitle job got from the model, marking the
   *  record `auto` so the next run leaves it alone; false when this workspace
   *  holds no chat with that id. Same path a rename from the sidebar uses. */
  applyAutoTitle?(conversationId: string, title: string): boolean;
}

/** Putting prompts into a chat and taking them out again. */
export interface HostSending {
  send(
    conversationId: string,
    text: string,
    attachments?: AttachmentData[],
    options?: FacadeSendOptions,
  ): Promise<ForgeRequestOutcome>;
  /** Isolated, no-tools contact generation on a currently ready model slot. */
  runContactPrompt?(
    text: string,
    systemPromptText: string,
    options?: { web?: boolean },
  ): Promise<string>;
  cancelContactPrompts?(): void;
  cancel(conversationId: string, reason?: string): Promise<void>;
  /** Interrupt only the active turn so a durable steering prompt can run next. */
  interrupt(conversationId: string): Promise<void>;
  queueIntent(conversationId: string): void;
}

/** The two owner-facing gates: tool approvals and agent questions. */
export interface HostApprovalsAndQuestions {
  addApprovalSink(sink: ToolApprovalSink): { dispose(): void };
  pendingApprovalForConversation(conversationId: string): ToolApprovalRequestEvent | undefined;
  hasPendingQuestion(conversationId: string): boolean;
  resolveApproval(
    id: string,
    decision: import('./approval/approvalMessages').ApprovalDecision,
    source: import('./approval/approvalMessages').ApprovalAnswerSource,
  ): void;
  resetApprovals(conversationId: string): Promise<boolean>;
  addQuestionSink(sink: UserQuestionSink): { dispose(): void };
  /** Answers an outstanding agent question from a non-local surface. */
  answerQuestion(id: string, text: string): boolean;
  answerQuestionStructured(id: string, answer: StructuredAnswer): boolean;
  skipQuestion(id: string): boolean;
  /** Cancels an outstanding agent question when its remote presentation fails. */
  dismissQuestion(id: string): boolean;
}

/** Machine-to-machine addressing: which chat an agent's message lands in, and
 *  the CLI agent links hanging off it. */
export interface HostAgentRouting {
  routeInboundAgent(
    sender: AgentSender,
    selection: InboundAgentSelection,
    requireRoom?: InboundChatRoomCheck,
  ): Promise<InboundAgentTarget>;
  getAgentLink(conversationId: string, kind: AgentKind): AgentLink | undefined;
  askAgent: AskAgentFacadeHandler;
  setRecoveryReplyRoute(conversationId: string, route: RecoveryReplyRoute | undefined): boolean;
}

/** The model slots and the backend processes behind them. */
export interface HostModels {
  unloadModels(): Promise<void>;
  /** Unload only the model this conversation uses; other loaded models stay. */
  unloadConversationModel(
    conversationId: string,
  ): Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  restartModel(modelName: string): Promise<void>;
  backendProcesses?(): readonly BackendProcess[];
}

/** One chat's context and Clanker gate: how much room it has, and what it may do
 *  without a card. */
export interface HostContext {
  /** Per-slot context for one conversation — `num_ctx / n_parallel`, not num_ctx. */
  contextBudget(conversationId: string): { used: number; max: number } | undefined;
  /** Measured context apportioned across system instructions, tools and transcript. */
  contextBreakdown(
    conversationId: string,
  ): { instructions: number; tools: number; conversation: number } | undefined;
  compact(
    conversationId: string,
    options?: {
      trigger?: CompactionTrigger;
      remoteOrigin?: { channel: string; chatId: string };
    },
  ): Promise<CompactionOutcome>;
  /** Optional compaction progress subscription; the runtime treats omission as a no-op. */
  onCompactionEvent?(listener: (event: CompactionEvent) => void): { dispose(): void };
  /**
   * Clanker mode for one chat and no other: keyed calls run with no card, and
   * anything with no key still gets a card. It is deliberately NOT a tool: a model
   * able to switch it on could disable its own approval gate. Only
   * owner-authenticated surfaces (the sidebar, a remote `/clanker`) reach it.
   */
  clankerMode(conversationId: string): boolean;
  setClankerMode(conversationId: string, on: boolean): void;
}

/** Everything the host tells the outside world: notices, the status snapshot,
 *  host-activity and notification streams. */
export interface HostActivity {
  showConversationNotice(conversationId: string, message: string): void;
  /**
   * Save a status row on the conversation itself, and sync it out.
   *
   * Unlike `showConversationNotice`, which is a live display message that is
   * gone on the next reload, this row is persisted with the chat and re-rendered
   * from its transcript — so a fact the owner must not lose survives with no
   * remote transport subscribed. False when this window has no such chat.
   */
  recordConversationNotice(conversationId: string, message: string): boolean;
  status(): ForgeHostStatus;
  /** Optional host state subscription for paired chats (model, backend, or turn changes). */
  onHostActivity?(listener: HostActivityListener): { dispose(): void };
  /** Publish host news from outside the sidebar (the agent bus's progress notice). */
  emitHostActivity?(event: HostActivityEvent): void;
  /** Optional subscribed transport count; an omitted hook means 0 (not ready). */
  hostActivityListenerCount?(): number;
  /**
   * Subscribe to agent-authored notify_user messages.
   *
   * The listener resolves to the number of chats it reached, which the tool
   * reports to the model verbatim -- so a transport that delivered nothing must
   * return 0 rather than pretending.
   */
  onUserNotification?(sink: UserNotificationSink): { dispose(): void };
  /**
   * Register the inverse of `onUserNotification`: how many chats a
   * notification WOULD reach, asked before sending rather than learned after.
   *
   * A turn needs the answer up front, because what it should do differs --
   * write the update in chat, or push it -- and by the time the count comes
   * back from a send it is too late to have made that choice. Optional on the
   * same terms as the hooks above; unregistered means reach 0.
   */
  setReachProbe?(probe: (conversationId: string) => number): { dispose(): void };
  /**
   * Takes this turn's speed line for a conversation, once, or undefined: the
   * turn runner sums that turn's own server timings, and asking twice gets
   * undefined, so one turn's speed can only ever reach a phone once.
   */
  takeTurnSpeedLine?(conversationId: string): string | undefined;
  onAgentProgress?(listener: (event: AgentProgressEvent) => void): { dispose(): void };
}
