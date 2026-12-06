import * as vscode from 'vscode';
import type { IBackendPool } from '../backend/BackendPool';
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { HostToWebview } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import { isCloudProvider } from '../llm/CloudProviders';
import type { AttachmentData } from './messageBridge';
import { appendUserPrompt, type UserPromptOptions } from './transcriptMutations';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import { visionTurnPreflight } from './turn/turnPreflight';
import { CheckpointStack } from '../checkpoint/CheckpointStack';
import { ToolRegistry } from '../tools/ToolRegistry';
import type { KeepUndoCodeLensProvider } from './KeepUndoCodeLens';
import { ToolFailureTracker } from '../tools/StripTools';
import { SessionTimer } from './conversation/SessionTimer';
import { LiveStreamMeter, type LiveStreamEstimate } from './LiveStreamMeter';
import { wireSessionTimer } from './conversation/sessionTimerWiring';
import type { SidebarProviderEvents } from './providerEvents';
import { getLogger } from '../util/logger';
import { CapabilityCache } from './CapabilityCache';
import { ToolDispatch, type OpenFileOptions } from './toolDispatch/ToolDispatch';
import { TurnLifecycle } from './turn/TurnLifecycle';
import { runCliTurn } from './turn/CliTurn';
import type {
  AgentLoopTurnDependencies,
  MidTurnTellServices,
  TurnServices,
} from './turn/turnServices';
import { buildTurnServices } from './turn/turnServicesAssembly';
import { runPromptToMarkdown, type PromptRunOptions } from './PromptRun';
import { runLocalProviderTurn } from './turn/ProviderTurn';
import { runCloudProviderTurn } from './turn/cloudProviderTurn';
import type { ForgeTurnOutcome } from './turn/turnOutcome';
import type { DiffDecorations } from './DiffDecorations';
import { ToolApprovalService } from './approval/ToolApprovalService';
import { createChatRuleApproval } from './approval/chatRuleApproval';
import { writeApprovalAlways } from '../approval/approvalPolicyRules';
import { chatClankerRecords } from './chatClanker';
import { clearTrashRefusals } from '../tools/trashRefusal';
import { disposeAgentConversation } from './agentConversationDisposal';
import type { ApprovalAnswerSource, ApprovalDecision } from './approval/approvalMessages';
import type { ToolApprovalSink, ToolApprovalRequestEvent } from './approval/ToolApprovalService';
import { recordModelUsage } from './modelManager/usageTracker';
import type { AgentProgressEvent, AgentProgressListener } from './turn/AgentProgress';
import { CliAgentDriver } from '../cliAgents/CliAgentDriver';
import { CliSessionRegistry, cliSessionRegistryFromConfig } from '../cliAgents/CliSessionRegistry';
import { ContactPromptGate } from './contactPrompt';
import { AgentProgressBus } from './AgentProgressBus';
import { runInWorkFolder } from '../util/workFolderScope';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';
import { validateWorkFolder } from '../util/workFolderValidation';
import { isPathInside } from '../util/pathContainment';
const log = getLogger();

export type { SidebarProviderEvents } from './providerEvents';

/** Construction options for `AgentLoop`. */
export interface AgentLoopOptions {
  // ── Core required services ───────────────────────────────────────────────
  pool: IBackendPool;
  getConfig: () => ForgeConfig;
  toolRegistry: ToolRegistry;
  checkpoints: CheckpointStack;
  codeLens: KeepUndoCodeLensProvider;
  diffDecorations: DiffDecorations;
  failureTracker: ToolFailureTracker;
  /** The wiring's live read of the file-change reminder setting, handed down to
   *  `ToolDispatch` so the reminder is not a setting the dispatch loop reads
   *  out of a module. Absent means off. */
  fileChangeReminderEnabled?: (() => boolean) | undefined;
  events: SidebarProviderEvents;
  post: (msg: HostToWebview) => void;
  getView: () => vscode.WebviewView | undefined;

  // ── Optional services ────────────────────────────────────────────────────
  templateEngine?: TemplateEngine | undefined;
  forgeLoader?: ForgeInstructionsLoader | undefined;
  secrets?: vscode.SecretStorage | undefined;
  workspaceRoot?: string | undefined;
  getConfigPath?: (() => string) | undefined;
  cliDriver?: CliAgentDriver | undefined;
  turnDeps?: AgentLoopTurnDependencies | undefined;

  // ── Lifecycle & telemetry callbacks (wired at construction) ──────────────
  /** Resolves a conversation id to its runtime object; without it the session timer is a no-op. */
  conversationLookup?: ((id: string) => ConversationRuntime | undefined) | undefined;
  /** Probes whether any remote transport is currently listening for this conversation. */
  remoteReach?: ((conversationId: string) => number) | undefined;
  /** Fired once per round on token usage and once at turn end (never per token). */
  onContextChanged?: ((convId: string) => void) | undefined;
  /** Mid-turn compaction hook invoked when a long turn nears its context budget. */
  compactMidTurn?: TurnServices['compactMidTurn'] | undefined;
  /** Mid-turn tell drain, check-in clock, and task-start hooks. */
  midTurnTells?: MidTurnTellServices | undefined;
  /** Snapshots transcript mutations while a turn is still in progress. */
  onTranscriptChanged?: ((convId: string) => void) | undefined;
  /** Reports the tool set offered to the model for session-log telemetry. */
  onToolsOffered?: TurnServices['onToolsOffered'] | undefined;
  /** Reports text-form tool calls detected in model output for session-log telemetry. */
  onTextToolCalls?: TurnServices['onTextToolCalls'] | undefined;
  /** Reports per-request timing/token stats for turn-speed and session-log tracking. */
  onRequestStats?: TurnServices['onRequestStats'] | undefined;
}

export class AgentLoop {
  /** Streaming/cancellation state for every conversation. */
  private readonly lifecycle = new TurnLifecycle();
  private readonly capabilities = new CapabilityCache();
  private readonly toolDispatch: ToolDispatch;
  private readonly approvals: ToolApprovalService;
  private readonly workspaceRoot: string;
  private readonly cliSessions: CliSessionRegistry;
  /** Collaborators handed to every turn module. Assembled once, in the ctor. */
  private readonly services: TurnServices;
  /** Every out-of-band prompt remains independently cancellable by owner. */
  private readonly promptRunControllers = new Map<AbortController, string | undefined>();
  private readonly contactGate: ContactPromptGate;
  private readonly sessionTimer = new SessionTimer();
  private readonly streamMeter = new LiveStreamMeter();
  private readonly post: (msg: HostToWebview) => void;
  private readonly getConfigPath: (() => string) | undefined;
  private readonly conversationLookup: ((id: string) => ConversationRuntime | undefined) | null;
  private readonly midTurnTells: MidTurnTellServices | undefined;
  private readonly onTranscriptChanged: ((convId: string) => void) | undefined;
  private readonly progress = new AgentProgressBus();

  /** Total active agent time in ms for a conversation (including in-progress). */
  getSessionActiveMs(conv: ConversationRuntime): number {
    return this.sessionTimer.totalActiveMs(conv);
  }

  /** What the running request has streamed so far, estimated; undefined when idle. */
  getLiveStream(id: string): LiveStreamEstimate | undefined {
    return this.lifecycle.isStreaming(id) ? this.streamMeter.read(id) : undefined;
  }

  /** Restore unfinished intervals after a VS Code reload. Call once at startup. */
  restoreSessionTimers(session: SidebarRuntime): void {
    this.sessionTimer.restoreUnfinishedIntervals(session);
  }

  onAgentProgress(listener: AgentProgressListener): { dispose(): void } {
    return this.progress.onAgentProgress(listener);
  }

  get streaming(): boolean {
    return this.lifecycle.streaming;
  }
  isStreamingConv(id: string): boolean {
    return this.lifecycle.isStreaming(id);
  }
  /** Why the last turn on this conversation stopped short, if it did. */
  incompleteTurnReason(id: string): string | undefined {
    return this.lifecycle.incompleteReason(id);
  }

  beginBackgroundWork(convId: string): () => void {
    return this.lifecycle.beginBackgroundWork(convId);
  }

  isCancellationPending(id: string): boolean {
    return this.lifecycle.isCancellationPending(id);
  }
  getStreamingIds(): ReadonlySet<string> {
    return this.lifecycle.streamingIds();
  }
  getModelDemandIds = (): ReadonlySet<string> => this.lifecycle.modelDemandIds();

  constructor(options: AgentLoopOptions) {
    this.post = options.post;
    this.getConfigPath = options.getConfigPath;
    this.conversationLookup = options.conversationLookup ?? null;
    this.midTurnTells = options.midTurnTells;
    this.onTranscriptChanged = options.onTranscriptChanged;
    this.workspaceRoot = options.workspaceRoot ?? options.forgeLoader?.root ?? '';
    this.cliSessions =
      options.turnDeps?.cliSessions ?? cliSessionRegistryFromConfig(options.getConfig());
    const { approvals, toolDispatch } = this.createApprovalsAndDispatch(options);
    this.approvals = approvals;
    this.toolDispatch = toolDispatch;
    this.services = this.createTurnServices(options);
    this.contactGate = new ContactPromptGate({
      services: this.services,
      streamingIds: () => this.lifecycle.streamingIds(),
      conversationLookup: () => this.conversationLookup,
      ownerPromptRunCount: () =>
        [...this.promptRunControllers.values()].filter((id) => id !== '__forge_contact__').length,
      abortContactRuns: () => this.abortPromptRuns('__forge_contact__'),
    });
  }

  private createApprovalsAndDispatch(options: AgentLoopOptions): {
    approvals: ToolApprovalService;
    toolDispatch: ToolDispatch;
  } {
    const {
      getConfig,
      toolRegistry,
      checkpoints,
      codeLens,
      diffDecorations,
      failureTracker,
      fileChangeReminderEnabled,
      events,
      post,
      getView,
    } = options;
    // Decision and storage share one key-rule seam beside the queue that settles clicks.
    const chatRuleApproval = createChatRuleApproval({
      getConfig,
      ...(this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}),
      ...(this.getConfigPath ? { configPath: this.getConfigPath() } : {}),
      // The same reader the queue uses, so the seam and the queue cannot disagree.
      clankerMode: (conversationId) => this.approvals.getClankerModeForApproval(conversationId),
      recordAutoGate: (event) => this.approvals.autoApproved(event),
      lookup: (conversationId) => this.conversationLookup?.(conversationId),
      persist: (conversationId) => this.onTranscriptChanged?.(conversationId),
      writeAlways: (keys) => writeApprovalAlways(this.getConfigPath?.(), keys, this.workspaceRoot),
    });
    const approvals = new ToolApprovalService(
      post,
      getView,
      undefined,
      () => getConfig().permissions?.approval_timeout_minutes,
      chatClankerRecords((conversationId) => this.conversationLookup?.(conversationId)),
      // An "Allow for this chat" answer writes through this queue alone, so a phone
      // click and a sidebar click cannot store different rules for the same card.
      chatRuleApproval.allow,
      chatRuleApproval.always,
    );
    if (toolRegistry.exfilTaint) approvals.setExfilTaintStore(toolRegistry.exfilTaint);
    approvals.setApprovalLifecycle(
      (convId) => this.sessionTimer.pauseApproval(convId),
      (convId) => this.sessionTimer.resumeApproval(convId),
    );
    wireSessionTimer(events, {
      timer: this.sessionTimer,
      lookup: (id) => this.conversationLookup?.(id),
      onTranscriptChanged: (convId) => this.onTranscriptChanged?.(convId),
    });
    const toolDispatch = new ToolDispatch({
      toolRegistry,
      checkpoints,
      codeLens,
      failureTracker,
      post,
      requestApproval: (name, detail, isDangerous, convId, signal, requestOptions) =>
        // The sixth argument is the whole gate: `gateKind`, reason, and decline alternative.
        approvals.request(name, detail, isDangerous, convId, signal, requestOptions),
      diffDecorations,
      // Built above, next to the queue that answers the click it offers.
      chatRuleApproval,
      fileChangeReminderEnabled,
    });
    return { approvals, toolDispatch };
  }

  private createTurnServices(options: AgentLoopOptions): TurnServices {
    return buildTurnServices({
      pool: options.pool,
      getConfig: options.getConfig,
      toolRegistry: options.toolRegistry,
      toolDispatch: this.toolDispatch,
      failureTracker: options.failureTracker,
      approvals: this.approvals,
      checkpoints: options.checkpoints,
      lifecycle: this.lifecycle,
      events: options.events,
      post: options.post,
      workspaceRoot: this.workspaceRoot,
      streamMeter: this.streamMeter,
      cliSessions: this.cliSessions,
      capabilities: this.capabilities,
      promptRunControllers: this.promptRunControllers,
      ...(options.secrets ? { secrets: options.secrets } : {}),
      ...(options.templateEngine ? { templateEngine: options.templateEngine } : {}),
      ...(options.forgeLoader ? { forgeLoader: options.forgeLoader } : {}),
      ...(options.cliDriver ? { cliDriver: options.cliDriver } : {}),
      ...(this.getConfigPath ? { getConfigPath: this.getConfigPath } : {}),
      onContextChanged: options.onContextChanged,
      onToolsOffered: options.onToolsOffered,
      onTextToolCalls: options.onTextToolCalls,
      onRequestStats: options.onRequestStats,
      conversationLookup: () => this.conversationLookup,
      remoteReach: options.remoteReach,
      ...(options.turnDeps?.listMemoryLines && {
        listMemoryLines: options.turnDeps.listMemoryLines,
      }),
      compactMidTurn: options.compactMidTurn,
      midTurnTells: this.midTurnTells,
      warnOnce: (key, message) => this.warnOnce(key, message),
      recordTranscriptMutation: (conv) => this.recordTranscriptMutation(conv),
      emitAgentProgress: (event) => this.progress.emit(event),
      commitUserPrompt: (conv, text, attachments, promptOptions) =>
        this.commitUserPrompt(conv, text, attachments, promptOptions),
      waitForCancelledTurns: () => this.waitForCancelledTurns(),
    });
  }

  disposeConversation(id: string): Promise<void> {
    return disposeAgentConversation(id, {
      approvals: this.approvals,
      exfilTaint: this.services.toolRegistry.exfilTaint,
      lookup: (conversationId) => this.conversationLookup?.(conversationId),
      sessionTimer: this.sessionTimer,
      streamMeter: this.streamMeter,
      cliSessions: this.cliSessions,
    });
  }

  dispose(): Promise<void> {
    this.approvals.dispose();
    clearTrashRefusals();
    this.sessionTimer.dispose();
    this.progress.clear();
    return this.cliSessions.dispose();
  }

  async stopStreamingIfNeeded(convId?: string): Promise<void> {
    return this.lifecycle.stopStreaming(convId);
  }

  cancel(convId?: string, reason?: string): Promise<void> {
    // Approvals and the standalone prompt run are AgentLoop's, not the
    // lifecycle's: a pending confirmation and a /compact summary are neither
    // of them a turn.
    this.approvals.cancelConversation(convId);
    this.abortPromptRuns(convId);
    return this.lifecycle.cancel(convId, reason);
  }

  /** Interrupt a turn for steering without unloading its backend/model. */
  interrupt(convId: string): Promise<void> {
    this.approvals.cancelConversation(convId);
    this.abortPromptRuns(convId);
    return this.lifecycle.interrupt(convId);
  }

  private abortPromptRuns(conversationId?: string): void {
    for (const [ctrl, owner] of this.promptRunControllers) {
      if (conversationId === undefined || owner === conversationId) ctrl.abort();
    }
  }

  async waitForCancelledTurns(): Promise<void> {
    return this.lifecycle.waitForCancelledTurns();
  }

  /**
   * Runtime per-conversation toggle for Clanker (autonomous approval) mode.
   * Kept as a method rather than a construction option because `/clanker`,
   * remote commands, and new-chat arming mutate it dynamically at runtime.
   */
  setClankerMode(conversationId: string, on: boolean): void {
    this.approvals.setClankerMode(conversationId, on);
  }

  getClankerMode(conversationId: string): boolean {
    return this.approvals.getClankerMode(conversationId);
  }

  /** Settle a card with the owner's answer, from whichever surface answered it; the
   *  queue alone turns an `allowChat` answer into a chat rule.
   */
  resolveConfirmation(id: string, decision: ApprovalDecision, source: ApprovalAnswerSource): void {
    this.approvals.resolve(id, decision, source);
  }

  addApprovalSink(sink: ToolApprovalSink): { dispose(): void } {
    return this.approvals.addSink(sink);
  }

  pendingApproval(): ToolApprovalRequestEvent | undefined {
    return this.approvals.pending();
  }

  pendingApprovalForConversation = (id: string) => this.approvals.pendingForConversation(id);
  pendingApprovalConversationIds = (): Set<string> => this.approvals.pendingConversationIds();

  clearCapabilityCache(): void {
    this.capabilities.clear();
  }

  async openFile(filePath: string, options?: OpenFileOptions): Promise<void> {
    return this.toolDispatch.openFile(filePath, options);
  }

  async runTurn(
    conv: ConversationRuntime,
    model: ModelConfig,
    text: string,
    attachments?: AttachmentData[],
    promptOptions?: UserPromptOptions,
  ): Promise<ForgeTurnOutcome> {
    const convId = conv.id;
    // Stamp every message this turn emits with the chat it belongs to. Widening,
    // not a new shape: `conversationId` is already a field on most `HostToWebview`
    // members, and the webview ignores it on the window-wide ones. The annotation
    // carries that proof; an assertion would have said the same thing with less.
    const postC = (msg: HostToWebview): void => {
      const stamped: HostToWebview & { conversationId?: string } = {
        ...msg,
        conversationId: convId,
      };
      this.post(stamped);
    };
    if (conv.workFolder) {
      const validation = await validateWorkFolder(conv.workFolder, windowWorkspaceRoot() ?? '');
      if (!validation.ok) {
        const error = validation.missing
          ? `This chat works in ${conv.workFolder}, which no longer exists. Start a new chat.`
          : validation.message;
        postC({ type: 'error', message: error });
        postC({ type: 'done', finishReason: 'error' });
        return { kind: 'failed', error, finalText: '' };
      }
    }
    return runInWorkFolder(conv.workFolder, () =>
      this.runTurnInWorkFolder(conv, model, text, attachments, promptOptions, postC),
    );
  }

  private async runTurnInWorkFolder(
    conv: ConversationRuntime,
    model: ModelConfig,
    text: string,
    attachments: AttachmentData[] | undefined,
    promptOptions: UserPromptOptions | undefined,
    postC: (msg: HostToWebview) => void,
  ): Promise<ForgeTurnOutcome> {
    await this.waitForCancelledTurns();
    const convId = conv.id;
    if (!promptOptions?.internal) this.approvals.beginTurn(convId);
    // A new turn supersedes whatever the previous one ended as; auto-compact
    // resume reads this and must never act on a stale verdict.
    this.lifecycle.clearIncomplete(convId);
    const hasImage = attachments?.some((attachment) => attachment.mediaType.startsWith('image/'));
    const preflight = visionTurnPreflight(model, hasImage === true);
    if (preflight) {
      postC(preflight.notice);
      return preflight.outcome;
    }
    // A user-typed prompt starts a task; a tell source that measures wall time
    // per task needs that boundary. An `internal` send (an auto-compaction
    // resume) belongs to the task already running, so it does not restart the
    // clock. Placed before the CLI branch so the clock stays right when the
    // conversation runs a CLI agent or its model is switched mid-task.
    if (!promptOptions?.internal) this.midTurnTells?.onTaskStart?.(convId);
    // The turn's own beginning, published before anything it says. A turn that
    // names no tool and says nothing emits only its closing event, so a sink
    // that times turns could not tell when it started and reported it as 0 s
    // (audit F4). Same boundary as `onTaskStart` above: an `internal` send is
    // the auto-compaction resume of the task already running, so it opens no
    // new turn. Placed before the CLI branch for the same reason as the clock -
    // a conversation running a CLI agent must stay timed the same way.
    if (!promptOptions?.internal) this.progress.emit({ conversationId: convId, kind: 'start' });
    if (model.provider === 'cli') {
      if (conv.bridgeMarker) {
        const error =
          'Bridged Forge chats require a native model; use an explicitly approved new Codex bridge task.';
        postC({ type: 'error', message: error });
        return { kind: 'failed', error, finalText: '' };
      }
      return runCliTurn(this.services, conv, model, text, attachments, postC, promptOptions);
    }
    return this.runModelProviderTurn(conv, model, text, attachments, promptOptions, postC);
  }

  private async runModelProviderTurn(
    conv: ConversationRuntime,
    model: ModelConfig,
    text: string,
    attachments: AttachmentData[] | undefined,
    promptOptions: UserPromptOptions | undefined,
    postC: (msg: HostToWebview) => void,
  ): Promise<ForgeTurnOutcome> {
    const convId = conv.id;
    const ctrl = new AbortController();
    this.lifecycle.register(convId, ctrl);
    // conv.active_model is set by the caller (SidebarProvider) to the full
    // selection id, incl. any @profile — don't clobber it with the base name (F6).
    conv.active_model ??= model.name;
    conv.updatedAt = Date.now();

    const editorFile = vscode.window.activeTextEditor?.document.uri.fsPath;
    const activeFile =
      conv.workFolder && editorFile && !isPathInside(conv.workFolder, editorFile)
        ? undefined
        : editorFile;
    log.debug(`[AgentLoop] runTurn model=${model.name} conv=${convId}`);
    // Usage tracking (F7/2.3): single choke point for every provider.
    const configPath = this.getConfigPath?.();
    if (configPath) recordModelUsage(configPath, model.name);

    const request = {
      conv,
      model,
      text,
      attachments,
      ...(promptOptions ? { promptOptions } : {}),
      activeFile,
      ctrl,
      postC,
    };
    const outcome = await (isCloudProvider(model.provider)
      ? runCloudProviderTurn(this.services, request)
      : runLocalProviderTurn(this.services, request));
    if (
      (outcome.kind === 'cancelled' || outcome.kind === 'interrupted') &&
      ctrl.signal.reason instanceof Error
    ) {
      return { ...outcome, stopReason: ctrl.signal.reason.message };
    }
    return outcome;
  }
  private commitUserPrompt(
    conv: ConversationRuntime,
    text: string,
    attachments?: AttachmentData[],
    options?: UserPromptOptions,
  ): void {
    appendUserPrompt(conv, text, attachments, options);
    this.recordTranscriptMutation(conv);
  }

  private recordTranscriptMutation(conv: ConversationRuntime): void {
    conv.updatedAt = Date.now();
    this.onTranscriptChanged?.(conv.id);
  }

  /**
   * Publish a progress event raised outside the turn path — the sidebar's
   * webview-only status rows (notices, mid-turn errors) that
   * `SidebarProvider.post` folds in. The turn emits its own commentary and
   * tool milestones.
   */
  reportProgress(event: AgentProgressEvent): void {
    this.progress.emit(event);
  }

  runPromptToMarkdown(
    text: string,
    conversationId?: string,
    options?: PromptRunOptions,
  ): Promise<string> {
    return runPromptToMarkdown(this.services, text, conversationId, options);
  }

  /**
   * Runs the contact-only prompt without allowing PromptRun to cold-start or
   * evict a model. Delegates to the gate, which owns the reservation counter so
   * two contact batches cannot both observe the same free slot.
   */
  async runContactPrompt(
    text: string,
    systemPromptText: string,
    options?: { web?: boolean },
  ): Promise<string> {
    return this.contactGate.run(text, systemPromptText, options);
  }

  cancelContactPrompts(): void {
    this.contactGate.cancel();
  }
  private warnOnce(key: string, message: string): void {
    this.capabilities.warnOnce(key, message, (text) => void vscode.window.showWarningMessage(text));
  }
}
