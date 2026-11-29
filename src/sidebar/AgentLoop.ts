import * as vscode from 'vscode';
import type { IBackendPool } from '../backend/BackendPool';
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { HostToWebview } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './sessionTypes';
import { isCloudProvider } from '../llm/CloudProviders';
import type { AttachmentData } from './messageBridge';
import { appendUserPrompt, type UserPromptOptions } from './transcriptMutations';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import { visionTurnPreflight } from './turnPreflight';
import { CheckpointStack } from '../checkpoint/CheckpointStack';
import { ToolRegistry } from '../tools/ToolRegistry';
import type { KeepUndoCodeLensProvider } from './KeepUndoCodeLens';
import { ToolFailureTracker } from '../tools/StripTools';
import { SessionTimer } from './SessionTimer';
import { LiveStreamMeter, type LiveStreamEstimate } from './LiveStreamMeter';
import { wireSessionTimer } from './sessionTimerWiring';
import type { SidebarProviderEvents } from './providerEvents';
import { getLogger } from '../util/logger';
import { CapabilityCache } from './CapabilityCache';
import { ToolDispatch, type OpenFileOptions } from './ToolDispatch';
import { TurnLifecycle } from './TurnLifecycle';
import { runCliTurn } from './CliTurn';
import type { AgentLoopTurnDependencies, MidTurnTellServices, TurnServices } from './turnServices';
import { buildTurnServices } from './turnServicesAssembly';
import { runPromptToMarkdown, type PromptRunOptions } from './PromptRun';
import { runLocalProviderTurn } from './ProviderTurn';
import { runCloudProviderTurn } from './cloudProviderTurn';
import type { ForgeTurnOutcome } from './turnOutcome';
import type { DiffDecorations } from './DiffDecorations';
import { ToolApprovalService } from './ToolApprovalService';
import { createChatRuleApproval } from './chatRuleApproval';
import { writeApprovalAlways } from './approvalPolicyRules';
import { chatClankerRecords } from './chatClanker';
import { clearTrashRefusals } from '../tools/trashRefusal';
import { disposeAgentConversation } from './agentConversationDisposal';
import type { ApprovalAnswerSource, ApprovalDecision } from './approvalMessages';
import type { ToolApprovalSink, ToolApprovalRequestEvent } from './ToolApprovalService';
import { recordModelUsage } from './modelManager/usageTracker';
import type { AgentProgressEvent, AgentProgressListener } from './AgentProgress';
import { CliAgentDriver } from '../agents/CliAgentDriver';
import { CliSessionRegistry, cliSessionRegistryFromConfig } from '../agents/CliSessionRegistry';
import { ContactPromptGate } from './contactPrompt';
import { AgentProgressBus } from './AgentProgressBus';
const log = getLogger();

export type { SidebarProviderEvents } from './providerEvents';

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
  /**
   * Resolves a conversation id to its runtime object. Set by the SidebarProvider
   * after construction; without it the session timer is a no-op.
   */
  private conversationLookup: ((id: string) => ConversationRuntime | undefined) | null = null;
  private remoteReach?: (conversationId: string) => number;
  private onContextChanged?: (convId: string) => void;
  private midTurnCompactor?: TurnServices['compactMidTurn'];
  private midTurnTells?: MidTurnTellServices;
  private onTranscriptChanged?: (convId: string) => void;
  private onToolsOffered?: TurnServices['onToolsOffered'];
  private onTextToolCalls?: TurnServices['onTextToolCalls'];
  private onRequestStats?: TurnServices['onRequestStats'];
  private readonly progress = new AgentProgressBus();

  /**
   * Registers the mid-turn context listener. A setter rather than an 18th
   * constructor parameter. Fired once per round, when the server reports that
   * round's token usage, and once more when the turn ends — never per token,
   * because publishing writes the HalluMeter bridge synchronously.
   */
  setContextChangedListener(listener: (convId: string) => void): void {
    this.onContextChanged = listener;
  }

  /** Registers mid-turn compaction; it needs compaction deps built after this loop. */
  setMidTurnCompactor(compactor: NonNullable<TurnServices['compactMidTurn']>): void {
    this.midTurnCompactor = compactor;
  }
  setMidTurnTells(tells: MidTurnTellServices): void {
    this.midTurnTells = tells;
  }
  setConversationLookup(lookup: (id: string) => ConversationRuntime | undefined): void {
    this.conversationLookup = lookup;
  }

  /** Registers the remote-reach probe used to tell a turn whether anyone is
   *  listening from a phone. A setter for the same reason as the two above. */
  setRemoteReach(probe: (conversationId: string) => number): void {
    this.remoteReach = probe;
  }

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

  /** Snapshots transcript mutations while a turn is still in progress. */
  setTranscriptChangedListener(listener: (convId: string) => void): void {
    this.onTranscriptChanged = listener;
  }

  setToolsOfferedListener(listener: NonNullable<TurnServices['onToolsOffered']>): void {
    this.onToolsOffered = listener;
  }

  /** Registers the text-form tool-call reporter used for the session-log row. */
  setTextToolCallsListener(listener: NonNullable<TurnServices['onTextToolCalls']>): void {
    this.onTextToolCalls = listener;
  }

  setRequestStatsListener(listener: NonNullable<TurnServices['onRequestStats']>): void {
    this.onRequestStats = listener;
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

  constructor(
    pool: IBackendPool,
    getConfig: () => ForgeConfig,
    toolRegistry: ToolRegistry,
    checkpoints: CheckpointStack,
    codeLens: KeepUndoCodeLensProvider,
    diffDecorations: DiffDecorations,
    failureTracker: ToolFailureTracker,
    events: SidebarProviderEvents,
    private readonly post: (msg: HostToWebview) => void,
    getView: () => vscode.WebviewView | undefined,
    templateEngine?: TemplateEngine,
    forgeLoader?: ForgeInstructionsLoader,
    secrets?: vscode.SecretStorage,
    workspaceRoot?: string,
    private readonly getConfigPath?: () => string,
    cliDriver?: CliAgentDriver,
    turnDeps?: AgentLoopTurnDependencies,
  ) {
    this.workspaceRoot = workspaceRoot ?? forgeLoader?.root ?? '';
    this.cliSessions = turnDeps?.cliSessions ?? cliSessionRegistryFromConfig(getConfig());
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
    this.approvals = new ToolApprovalService(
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
    this.approvals.setApprovalLifecycle(
      (convId) => this.sessionTimer.pauseApproval(convId),
      (convId) => this.sessionTimer.resumeApproval(convId),
    );
    wireSessionTimer(events, {
      timer: this.sessionTimer,
      lookup: (id) => this.conversationLookup?.(id),
      onTranscriptChanged: (convId) => this.onTranscriptChanged?.(convId),
    });
    this.toolDispatch = new ToolDispatch(
      toolRegistry,
      checkpoints,
      codeLens,
      failureTracker,
      post,
      (name, detail, isDangerous, convId, signal, options) =>
        // The sixth argument is the whole gate: `gateKind`, the card's own
        // reason and the decline alternative. Written with five parameters
        // against `ToolDispatch`'s six-parameter signature, this adapter type-checks
        // and silently drops all three — which is how a dangerous `web_fetch`
        // reached the queue without the reason the card was raised for, and how
        // an unattended secret read was refused by policy instead of being
        // classified as the gate that raised it.
        this.approvals.request(name, detail, isDangerous, convId, signal, options),
      diffDecorations,
      // Built above, next to the queue that answers the click it offers.
      chatRuleApproval,
    );
    this.services = buildTurnServices({
      pool,
      getConfig,
      toolRegistry,
      toolDispatch: this.toolDispatch,
      failureTracker,
      approvals: this.approvals,
      checkpoints,
      lifecycle: this.lifecycle,
      events,
      post,
      workspaceRoot: this.workspaceRoot,
      streamMeter: this.streamMeter,
      cliSessions: this.cliSessions,
      capabilities: this.capabilities,
      promptRunControllers: this.promptRunControllers,
      ...(secrets ? { secrets } : {}),
      ...(templateEngine ? { templateEngine } : {}),
      ...(forgeLoader ? { forgeLoader } : {}),
      ...(cliDriver ? { cliDriver } : {}),
      ...(this.getConfigPath ? { getConfigPath: this.getConfigPath } : {}),
      getOnContextChanged: () => this.onContextChanged,
      getToolsOfferedListener: () => this.onToolsOffered,
      getTextToolCallsListener: () => this.onTextToolCalls,
      getRequestStatsListener: () => this.onRequestStats,
      getRemoteReach: () => this.remoteReach,
      ...(turnDeps?.listMemoryLines && { listMemoryLines: turnDeps.listMemoryLines }),
      getMidTurnCompactor: () => this.midTurnCompactor,
      getMidTurnTells: () => this.midTurnTells,
      warnOnce: (key, message) => this.warnOnce(key, message),
      recordTranscriptMutation: (conv) => this.recordTranscriptMutation(conv),
      emitAgentProgress: (event) => this.progress.emit(event),
      commitUserPrompt: (conv, text, attachments, options) =>
        this.commitUserPrompt(conv, text, attachments, options),
      waitForCancelledTurns: () => this.waitForCancelledTurns(),
    });
    this.contactGate = new ContactPromptGate({
      services: this.services,
      streamingIds: () => this.lifecycle.streamingIds(),
      conversationLookup: () => this.conversationLookup,
      ownerPromptRunCount: () =>
        [...this.promptRunControllers.values()].filter((id) => id !== '__forge_contact__').length,
      abortContactRuns: () => this.abortPromptRuns('__forge_contact__'),
    });
  }

  disposeConversation(id: string): Promise<void> {
    return disposeAgentConversation(id, {
      approvals: this.approvals,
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
    await this.waitForCancelledTurns();
    const convId = conv.id;
    if (!promptOptions?.internal) this.approvals.beginTurn(convId);
    // A new turn supersedes whatever the previous one ended as; auto-compact
    // resume reads this and must never act on a stale verdict.
    this.lifecycle.clearIncomplete(convId);
    const postC = (msg: HostToWebview): void =>
      this.post({ ...msg, conversationId: convId } as HostToWebview);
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
    const ctrl = new AbortController();
    this.lifecycle.register(convId, ctrl);
    // conv.active_model is set by the caller (SidebarProvider) to the full
    // selection id, incl. any @profile — don't clobber it with the base name (F6).
    conv.active_model ??= model.name;
    conv.updatedAt = Date.now();

    const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
    log.debug(`[AgentLoop] runTurn model=${model.name} conv=${convId}`);
    // Usage tracking (F7/2.3): single choke point for every provider — fire
    // and forget, debounced, never throws into the request path.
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
