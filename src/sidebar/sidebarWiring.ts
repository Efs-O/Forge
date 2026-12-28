/**
 * Builds the collaborators `SidebarProvider` coordinates.
 *
 * Split out of the provider so its constructor states *what* the sidebar is
 * made of rather than how each part is wired. Everything the parts need from
 * the provider arrives through `SidebarHost`, which is the provider's own
 * surface expressed as callbacks — no part reaches back into it directly.
 *
 * `wireSidebar` is the construction order and nothing else: each collaborator's
 * configuration lives in the `wire*` module named beside it, and the `refs` box
 * (see `sidebarWiringRefs.ts`) carries the reads that reach a collaborator
 * built later. Reading the function below top to bottom gives the dependency
 * order; a collaborator's callbacks are read in its own file.
 */

import type * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import type { HostToWebview } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import type { UserQuestionService } from './UserQuestionService';
import type { UserNotificationService } from './UserNotificationService';
import type { IBackendPool } from '../backend/BackendPool';
import type { ModelLogFollowers } from '../backend/showModelLog';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import type { ToolRegistry } from '../tools/ToolRegistry';
import type { ToolFailureTracker } from '../tools/StripTools';
import type { KeepUndoCodeLensProvider } from './KeepUndoCodeLens';
import type { DiffDecorations } from './DiffDecorations';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import type { CliSessionRegistry } from '../cliAgents/CliSessionRegistry';
import type { AgentLoop, SidebarProviderEvents } from './AgentLoop';
import type { SlashCommandHandler } from './SlashCommandHandler';
import type { ContextBudgetPublisher } from './ContextBudgetPublisher';
import type { ConversationTabs } from './conversation/ConversationTabs';
import type { ChatAttachmentStore } from './ChatAttachmentStore';
import type { SendPipeline } from './SendPipeline';
import type { ArchivedSessions } from './conversation/ArchivedSessions';
import type { ConversationRetentionScheduler } from './conversation/ConversationRetentionScheduler';
import { ElapsedTimeNote } from '../agent/elapsedTimeNote';
import { MidTurnInbox } from '../agent/MidTurnInbox';
import { MidTurnTellDrain } from '../agent/MidTurnTellDrain';
import { RequestChainLifecycle } from './RequestChainLifecycle';
import { fileChangedReminderEnabledFor } from '../agent/fileChangeReminder';
import { createCompactionCounter } from './compaction/compactionCounter';
import { createTurnSpeedLedger, type TurnSpeedLedger } from '../sessions/turnSpeedTotals';
import { type SidebarPromptRouter } from './backgroundExitNotice';
import { registerWorkerChatWake } from '../chat/workerChatWake';
import { wireMidTurnTells } from './midTurnTellWiring';
import { wireConversationTabs } from './conversation/conversationTabsWiring';
import { wireSidebarTurnEvents } from './sidebarTurnEventsWiring';
import { wireSidebarAgentLoop } from './agentLoopWiring';
import { wireContextBudget } from './contextBudgetWiring';
import { wireCompactionDeps } from './compactionDepsWiring';
import { wireSlashHandler } from './slashHandlerWiring';
import { wireSendPipeline } from './sendPipelineWiring';
import { wirePromptRouter } from './promptRouterWiring';
import { wireQuestionAndApprovalSinks } from './questionApprovalSinksWiring';
import { requireRef, type WiredRefs } from './sidebarWiringRefs';

/** What the provider lends its collaborators. */
export interface SidebarHost {
  getConfig: () => ForgeConfig;
  setActiveModel: (name: string | null) => void;
  getSidebar: () => SidebarRuntime;
  setSidebar: (next: SidebarRuntime) => void;
  getActive: () => ConversationRuntime;
  getView: () => vscode.WebviewView | undefined;
  post: (msg: HostToWebview) => void;
  postModels: () => void;
  postSessionSync: () => void;
  markTellConsumed: (conversationId: string) => void;
  postTokenBudget: () => void;
  persistSession: (changedId?: string) => void | Promise<boolean>;
  persistSidebar: (next: SidebarRuntime) => Promise<boolean>;
  /** Writes only the active-conversation pointer — see `saveActiveConversationId`. */
  persistActiveId: () => void;
  baseOf: (id: string | null | undefined) => string | null;
  reindexCodebase: () => Promise<void>;
  newConversation: () => Promise<void>;
  clearMessages: () => void;
  submitPrompt: (text: string) => Promise<void>;
  undo: () => Promise<string[]>;
  keep: () => Promise<void>;
  /** Sole owner of the unload sequence; the slash command routes through it. */
  unloadModels: () => Promise<void>;
  unloadActiveModel: () => Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  isConversationQueued: (id: string) => boolean | undefined;
  isConversationDrafted: (id: string) => boolean | undefined;
  /**
   * Whether remote state (a chat binding, queued remote messages) pins this
   * conversation: `undefined` while the remote store has not loaded, `false`
   * when no remote runtime is configured.
   */
  remoteEvictionBlocks: (id: string) => boolean | undefined;
}

/** The construction-time collaborators, straight from the provider's ctor. */
export interface SidebarParts {
  pool: IBackendPool;
  checkpoints: CheckpointStack;
  toolRegistry: ToolRegistry;
  failureTracker: ToolFailureTracker;
  codeLens: KeepUndoCodeLensProvider;
  diffDecorations: DiffDecorations;
  events: SidebarProviderEvents;
  workspaceState: vscode.Memento;
  // Undefined is meaningful for each of these — the provider's own optional
  // constructor parameters are passed straight through.
  templateEngine: TemplateEngine | undefined;
  forgeLoader: ForgeInstructionsLoader | undefined;
  secrets: vscode.SecretStorage | undefined;
  workspaceRoot: string | undefined;
  getConfigPath: (() => string) | undefined;
  cliSessions: CliSessionRegistry | undefined;
  attachmentStore: ChatAttachmentStore | undefined;
  questions: UserQuestionService;
  notifications: UserNotificationService;
  archivedSessions?: ArchivedSessions;
  /** The registry following each configured `server_log`; `/logs` reveals a
   *  chat's own model through it. Undefined means the window follows none. */
  modelLogFollowers: ModelLogFollowers | undefined;
}

export interface SidebarRuntimeParts {
  agentLoop: AgentLoop;
  slashHandler: SlashCommandHandler;
  budget: ContextBudgetPublisher;
  tabs: ConversationTabs;
  retention: ConversationRetentionScheduler;
  send: SendPipeline;
  requestChains: RequestChainLifecycle;
  midTurnInbox: MidTurnInbox;
  /** Composes the sidebar inbox and the remote queue into one mid-turn drain. */
  tellDrain: MidTurnTellDrain;
  /** The one routing decision for a prompt: a busy chat's inbox, or a new turn. */
  promptRouter: SidebarPromptRouter;
  /** Each turn's server timings, summed as its requests settle, read by whoever
   *  delivers that turn's answer: only the turn runner knows what the turn cost. */
  turnSpeeds: TurnSpeedLedger;
}

export function wireSidebar(host: SidebarHost, parts: SidebarParts): SidebarRuntimeParts {
  const { pool, checkpoints, failureTracker, events, workspaceState } = parts;
  const refs: WiredRefs = {};
  const requestChains = new RequestChainLifecycle();
  const compactionCounter = createCompactionCounter({
    getConfig: host.getConfig,
    pool,
    secrets: parts.secrets,
  });
  const midTurnInbox = new MidTurnInbox();
  const tellDrain = new MidTurnTellDrain();
  // Forge's own tell: one note per task once it has been running a long time.
  const elapsedTimeNote = new ElapsedTimeNote(
    () => host.getConfig().elapsed_time_note?.after_minutes,
  );
  // File-change reminders default on; the owner can disable them with `file_changed: false`.
  // Read live at every record and drain, so switching the setting takes effect on
  // the next round with no reload. Handed to the tell wiring and to AgentLoop
  // (which hands it to ToolDispatch) rather than set on the reminder module.
  const fileChangeReminderEnabled = (): boolean => fileChangedReminderEnabledFor(host.getConfig());
  // One sum per conversation, opened and closed by `wireSidebarTurnEvents`
  // below: the request-stats listener is where every model request of every
  // turn already passes.
  const turnSpeeds = createTurnSpeedLedger();
  const midTurnTells = wireMidTurnTells({
    tellDrain,
    midTurnInbox,
    elapsedTimeNote,
    post: host.post,
    fileChangeReminderEnabled,
    onTellConsumed: host.markTellConsumed,
  });

  // Each step below takes only the collaborators its own module reads. The
  // `refs` box carries the reads that reach a collaborator built later.
  const agentLoop = wireSidebarAgentLoop({
    host,
    parts,
    refs,
    midTurnTells,
    turnSpeeds,
    fileChangeReminderEnabled,
  });
  const budget = wireContextBudget({ host, refs, agentLoop, requestChains });
  refs.budget = budget;
  const compactionDeps = wireCompactionDeps({
    host,
    parts,
    refs,
    budget,
    agentLoop,
    compactionCounter,
    elapsedTimeNote,
  });
  refs.compactionDeps = compactionDeps;
  const slashHandler = wireSlashHandler({ host, parts, refs, compactionDeps, agentLoop });
  refs.slashHandler = slashHandler;

  registerWorkerChatWake({
    openConversations: () => host.getSidebar().conversations,
    routeInternal: (text, id, origin) =>
      requireRef(refs.promptRouter, 'promptRouter').routeInternal(text, id, origin),
  });

  const send = wireSendPipeline({
    host,
    parts,
    refs,
    agentLoop,
    requestChains,
    budget,
    midTurnInbox,
  });
  refs.send = send;

  const { tabs, retention } = wireConversationTabs({
    host,
    parts,
    pool,
    checkpoints,
    failureTracker,
    events,
    agentLoop,
    requestChains,
    workspaceState,
  });
  refs.tabs = tabs;
  refs.retention = retention;

  // Wire last: this needs AgentLoop's events and slashHandler's listeners.
  wireSidebarTurnEvents({ events, host, slashHandler, agentLoop, turnSpeeds });

  wireQuestionAndApprovalSinks({ host, parts, agentLoop, send });

  const promptRouter = wirePromptRouter({ host, requestChains, midTurnInbox, agentLoop, send });
  refs.promptRouter = promptRouter;

  return {
    agentLoop,
    slashHandler,
    budget,
    tabs,
    retention,
    send,
    requestChains,
    midTurnInbox,
    tellDrain,
    promptRouter,
    turnSpeeds,
  };
}
