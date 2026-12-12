import * as vscode from 'vscode';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';
import type { IBackendPool } from '../backend/BackendPool';
import { restartBackend } from '../backend/restartBackend';
import { NO_LOG_FOLLOWERS, showModelLog, type ModelLogFollowers } from '../backend/showModelLog';
import { conversationModelName, resolveConversationModel } from '../chat/conversationModel';
import type { ForgeConfig } from '../config/types';
import type { ForgeSlashCommandId } from './messageBridge';
import type { SidebarProviderEvents } from './AgentLoop';
import { runInitForgeCommand } from './initForgeCommand';
import type { HostActivityEvent, HostActivityListener } from './HostActivity';
import {
  runCompaction,
  type CompactionDeps,
  type CompactionEvent,
  type CompactionOutcome,
  type CompactionTrigger,
} from './compaction/CompactionService';
import {
  activeFileBlock,
  activeSelectionBlock,
  formatContextBlocks,
} from '../vscode/editorContext';
import { deriveTitle, isUntitled, type ConversationRuntime } from './conversation/sessionTypes';
import { collectSystemReport } from '../system/SystemReport';
import { formatSystemReport } from '../system/formatSystemReport';
import {
  agentKindSchema,
  link,
  parseAgentIdentity,
  unlink,
} from '../agentMesh/links/chatAgentLinks';
import { pickAgentSession, type AgentSessionListers } from './linkAgentPicker';
import { runCheckinReminderPicker } from './checkinReminderCommand';
import { runChatModePicker } from './chatModeCommand';
import { resetChatApprovals } from '../approval/chatApprovalRules';
import {
  handleApprovalsSlashCommand,
  resetApprovalsForConversation,
} from './approval/approvalSlashCommands';
import { armNewChatClanker, clearChatClanker, clankerNewChatsFor } from './chatClanker';
import { clearConversationFileReads } from '../agent/fileChangeReminder';
import { errorMessage } from '../util/describeError';

/** The pool these commands act on. Pulled out of the bag below to keep that
 *  bag's declared size where `test/unit/DepsBagSize.test.ts` recorded it: `/logs`
 *  adds a follower registry to the bag, and this member moves out to pay for it. */
interface SlashBackendAccess {
  pool: IBackendPool;
}

export interface SlashCommandDeps extends CompactionDeps, SlashBackendAccess {
  /** UI-only commands still target the selected tab. */
  getActiveConv: () => ConversationRuntime;
  getConversations: () => ConversationRuntime[];
  getConfig: () => ForgeConfig;
  workspaceRoot?: string;
  getConfigPath?: () => string | undefined;
  events: SidebarProviderEvents;
  /** Owned by SidebarProvider. Both throw on failure; this handler reports it. */
  unloadModels: () => Promise<void>;
  unloadActiveModel: () => Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  reindexCodebase: () => Promise<void>;
  newConversation: () => Promise<void>;
  clearMessages: () => void;
  submitPrompt: (text: string) => Promise<void>;
  undo: () => Promise<string[]>;
  keep: () => Promise<void>;
  toggleClanker: (conversationId: string) => boolean;
  /** Arm or disarm one chat through the queue's writer and save it. A `/clear` that
   *  re-arms has no turn running to carry the save, exactly like the toggle above. */
  setClankerMode: (conversationId: string, on: boolean) => void;
  resetApprovals?: (conversationId: string) => Promise<boolean>;
  incompleteTurnReason: (conversationId: string) => string | undefined;
  isStreamingConv: (conversationId: string) => boolean;
  resumeAfterManualCompact: (conversationId: string, reason: string) => Promise<void>;
  /** Session listers for the 🔗 button and `/link`. The picker module owns the
   *  real ones (Claude Code's registry, the Codex daemon's thread list); this
   *  lets a test hand in fakes so no real CLI or daemon runs. */
  agentSessionListers?: AgentSessionListers;
  /** The registry that follows each configured `server_log` into its own output
   *  channel, which `/logs` reveals for the chat's own model. Absent means
   *  nothing is followed, and `/logs` says so instead of showing nothing. */
  modelLogFollowers?: ModelLogFollowers | undefined;
}

/** Commands that are the same for every chat, run blind. `/logs` is not one of
 *  them: which log to reveal depends on the model the asking chat uses, so it
 *  has a handler of its own. */
const VSCODE_COMMAND_BY_SLASH: Partial<Record<ForgeSlashCommandId, string>> = {
  showMemories: 'forge.showMemories',
  config: 'forge.openConfig',
  board: 'forge.agentBoard',
  reloadWindow: 'workbench.action.reloadWindow',
};

export class SlashCommandHandler {
  /** Remote transports subscribe here to observe compaction progress. */
  readonly compactionListeners = new Set<(event: CompactionEvent) => void>();
  /** Same idea, for state changes a paired chat cannot otherwise learn about. */
  readonly activityListeners = new Set<HostActivityListener>();

  constructor(private readonly deps: SlashCommandDeps) {}

  onCompactionEvent(listener: (event: CompactionEvent) => void): { dispose(): void } {
    this.compactionListeners.add(listener);
    return { dispose: () => this.compactionListeners.delete(listener) };
  }

  onHostActivity(listener: HostActivityListener): { dispose(): void } {
    this.activityListeners.add(listener);
    return { dispose: () => this.activityListeners.delete(listener) };
  }

  /**
   * How many transports are subscribed to host activity. The mesh's
   * pending-activity buffer reads this through the facade as its delivery
   * readiness: a facade that exists but has no subscribed sink would deliver
   * into the void, so the buffer only flushes once this is > 0.
   */
  hostActivityListenerCount(): number {
    return this.activityListeners.size;
  }

  /** Fan out to every subscribed transport. No listeners is the normal case:
   *  remote is opt-in, and these commands must not care whether it is up. */
  emitActivity(event: HostActivityEvent): void {
    for (const listener of this.activityListeners) listener(event);
  }

  async handle(
    commandId: ForgeSlashCommandId,
    agent?: { agentKind?: string; sessionId?: string; approvalAction?: 'reset' | 'invalid' },
  ): Promise<void> {
    const vscodeCommand = VSCODE_COMMAND_BY_SLASH[commandId];
    if (vscodeCommand) {
      await vscode.commands.executeCommand(vscodeCommand);
      return;
    }
    const handlers: Partial<Record<ForgeSlashCommandId, () => Promise<void>>> = {
      unloadModel: () =>
        this.runUnload(async () => {
          const { model, wasLoaded, serverStopped } = await this.deps.unloadActiveModel();
          return `Forge: ${model} ${wasLoaded ? 'unloaded' : 'was not loaded'}${serverStopped ? '; server stopped' : ''}.`;
        }),
      unloadAll: () =>
        this.runUnload(() => this.deps.unloadModels().then(() => 'Forge: all models unloaded.')),
      chatMode: () => this.runChatMode(),
      restartBackend: () => this.handleRestartBackend(),
      reindex: () => this.deps.reindexCodebase(),
      newChat: () => this.handleNewChat(),
      rename: () => this.renameConversation(),
      checkin: () => this.setCheckinReminder(),
      linkAgent: () => this.linkAgent(agent),
      unlinkAgent: async () => this.handleUnlinkAgent(agent),
      logs: async () => this.handleLogs(),
      context: () => this.chooseContext(),
      clearChat: async () => this.handleClearChat(),
      review: () => this.deps.submitPrompt(this.buildReviewPrompt()),
      compact: () => this.handleCompact(),
      undo: () => this.handleUndo(),
      keep: () => this.handleKeep(),
      system: () => this.handleSystemReport(),
      initForge: () => runInitForgeCommand(this.deps),
      clanker: async () => this.handleClanker(),
      approvals: () => handleApprovalsSlashCommand(this.deps, agent?.approvalAction),
    };
    const handler = handlers[commandId];
    if (handler) await handler();
  }

  private async handleRestartBackend(): Promise<void> {
    const { deps } = this;
    try {
      const modelName = deps.getConfig().active_model;
      if (modelName) {
        await restartBackend(deps.pool, deps.getConfig(), modelName, () =>
          deps.events.onBackendStopped?.(modelName),
        );
        deps.events.onBackendReady?.(modelName);
      } else {
        await deps.pool.stopAll();
        deps.events.onBackendStopped?.(modelName);
      }
      const outcome = modelName
        ? 'Forge: backend restarted.'
        : 'Forge: all backends stopped. Pick a model to start again.';
      void vscode.window.showInformationMessage(outcome);
      this.emitActivity({ text: outcome });
    } catch (err) {
      const message = `Forge: ${errorMessage(err)}`;
      void vscode.window.showErrorMessage(message);
      // A failed restart is the case a remote user most needs to hear:
      // silence would read as a backend that came back.
      this.emitActivity({ text: `Forge: backend restart failed. ${message}` });
    }
  }

  private async handleNewChat(): Promise<void> {
    await this.deps.newConversation();
    // Window-scoped on purpose: a chat bound to the old conversation stays
    // bound to it, so this is news about the window, not about that chat's
    // binding. /resume is how a remote user follows the new one.
    this.emitActivity({ text: 'Forge: started a new chat in this window.' });
  }

  private handleUnlinkAgent(agent?: { agentKind?: string }): void {
    const { deps } = this;
    if (!agent?.agentKind) {
      deps.post({ type: 'error', message: 'Choose an agent kind to unlink.' });
      return;
    }
    try {
      const kind = agentKindSchema.parse(agent.agentKind);
      if (unlink(deps.getActiveConv(), kind)) {
        deps.persistSession();
        deps.postSessionSync();
      }
    } catch (error) {
      deps.post({ type: 'error', message: `Could not unlink session: ${errorMessage(error)}` });
    }
  }

  /**
   * `/logs`: the log of the model THIS chat uses, not whichever backend the pool
   * last happened to touch. Revealing nothing, saying nothing and logging
   * nothing was the defect; a chat whose model has no log now gets the reason.
   */
  private handleLogs(): void {
    const { deps } = this;
    const conversation = deps.getActiveConv();
    const conversationId = conversation.id;
    const config = deps.getConfig();
    const outcome = showModelLog({
      entry: resolveConversationModel(config, conversationId, (id) =>
        deps.getConversations().find((candidate) => candidate.id === id),
      ),
      modelName: conversationModelName(config, conversation),
      followers: deps.modelLogFollowers ?? NO_LOG_FOLLOWERS,
      pool: deps.pool,
    });
    if (outcome.kind !== 'none') return;
    // Both, because each reaches an audience the other cannot: the notice is
    // what the local sidebar renders in the asking chat, and host activity is
    // what a paired remote chat hears.
    deps.post({ type: 'notice', message: outcome.reason, conversationId });
    this.emitActivity({ text: outcome.reason, ephemeral: true });
  }

  private handleClearChat(): void {
    const { deps } = this;
    // Conversation-scoped: only the chats bound here just lost their history.
    const conversationId = deps.getActiveConv().id;
    deps.clearMessages();
    // The secret flag, the approved hosts, the untrusted-content flag and the
    // reminder's record of what this chat read are conversation-scoped like
    // the history: `/clear` and a new chat are the only two things that clear
    // them, and a cleared chat must not stay gated for a read it no longer has.
    resetChatApprovals(deps.getActiveConv());
    clearConversationFileReads(conversationId);
    // Approval rules and Clanker go with that history too. The flag is posted
    // like any other queue change, so the tab cannot show a mode the record
    // does not carry.
    clearChatClanker(deps.getActiveConv());
    // With the owner's switch on, a cleared chat is a fresh chat, so it is
    // re-armed through the same seam a new chat uses, and the tab is told the
    // state the chat ends in rather than the momentary off it never keeps.
    const rearmed = armNewChatClanker(
      deps.getActiveConv(),
      { clankerNewChats: clankerNewChatsFor(deps.getConfig()) },
      {
        setClankerMode: deps.setClankerMode,
        showConversationNotice: (id, message) =>
          deps.post({ type: 'notice', message, conversationId: id }),
      },
    );
    if (!rearmed) deps.post({ type: 'clankerChanged', enabled: false, conversationId });
    this.emitActivity({ text: 'Forge: chat cleared.', conversationId });
  }

  private async handleCompact(): Promise<void> {
    const conversationId = this.deps.getActiveConv().id;
    // Capture this before compaction starts. The summarization is
    // background work, not a model turn, and must not make a cleanly
    // idle conversation look like it needs another response.
    const incompleteReason = this.deps.incompleteTurnReason(conversationId);
    const outcome = await this.compactConversation(conversationId, { auto: false });
    if (outcome === 'compacted' && incompleteReason !== undefined) {
      await this.deps.resumeAfterManualCompact(conversationId, incompleteReason);
    }
  }

  private async handleUndo(): Promise<void> {
    try {
      const restored = await this.deps.undo();
      void vscode.window.showInformationMessage(
        `Forge: undid last turn, restored ${restored.length} file(s)`,
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`Forge: ${errorMessage(err)}`);
    }
  }

  private async handleKeep(): Promise<void> {
    try {
      await this.deps.keep();
      void vscode.window.showInformationMessage('Forge: changes kept');
    } catch (err) {
      void vscode.window.showErrorMessage(`Forge: ${errorMessage(err)}`);
    }
  }

  private async handleSystemReport(): Promise<void> {
    const report = await collectSystemReport({
      backendProcesses: () => this.deps.pool.backendProcesses(),
    });
    // A notice row, not a model turn: this costs no tokens and needs no
    // backend, which is the point — it is most useful when the backend is
    // the thing eating the machine.
    this.deps.post({
      type: 'notice',
      message: formatSystemReport(report, { sidebar: true }),
      conversationId: this.deps.getActiveConv().id,
      preformatted: true,
    });
  }

  private handleClanker(): void {
    const conversationId = this.deps.getActiveConv().id;
    const on = this.deps.toggleClanker(conversationId);
    this.deps.post({
      type: 'notice',
      conversationId,
      message: on
        ? '\n> 💥 **Clanker Mode ON** — this chat only. Deny-listed destructive shell commands, Forge guard files, and sending data out after reading a secret still stop. `/clanker` again turns it off.\n'
        : '\n> 💥 **Clanker Mode OFF** — this chat is gated again. The approvals this chat earned are not revoked.\n',
    });
  }

  async resetApprovals(conversationId = this.deps.getActiveConv().id): Promise<boolean> {
    return resetApprovalsForConversation(this.deps, conversationId);
  }

  private async linkAgent(input?: { agentKind?: string; sessionId?: string }): Promise<void> {
    try {
      let kind: unknown = input?.agentKind;
      let sessionId: unknown = input?.sessionId;
      let sessionTitle: string | undefined;
      const conversation = this.deps.getActiveConv();
      const cwd = conversation.workFolder ?? windowWorkspaceRoot();
      if (!cwd) throw new Error('Open a workspace folder before linking a session.');
      if (kind === undefined && sessionId === undefined) {
        const picked = await vscode.window.showQuickPick(agentKindSchema.options, {
          title: 'Link an agent session',
          placeHolder: 'Choose the session kind',
        });
        if (!picked) return;
        kind = picked;
      }
      if (sessionId === undefined) {
        // A name from that kind's own list, not a typed id: Claude Code's
        // registry of live sessions started in this folder, or the Codex
        // daemon's thread list. Copilot has no lister, so it still goes to the
        // by-hand box it always used. `/link claude <id>` arrives here with an
        // id already, and is not asked to pick anything.
        const picked = await pickAgentSession(agentKindSchema.parse(kind), {
          config: this.deps.getConfig(),
          deps: {
            workspaceFolder: cwd,
            activeConversationId: conversation.id,
            conversations: this.deps.getConversations(),
          },
          ...(this.deps.agentSessionListers ? { listers: this.deps.agentSessionListers } : {}),
        });
        if (!picked) return;
        sessionId = picked.sessionId;
        sessionTitle = picked.title;
      }
      const identity = parseAgentIdentity(agentKindSchema.parse(kind), sessionId);
      const now = Date.now();
      link(conversation, {
        ...identity,
        cwd,
        // The session's own name, so the header strip reads like the rows
        // Forge creates itself. The by-hand path has no name to show, so it
        // keeps the id as its title, exactly as before.
        title: sessionTitle ?? identity.sessionId,
        linkedAt: now,
        lastUsedAt: now,
        origin: 'user-set',
      });
      this.deps.persistSession();
      this.deps.postSessionSync();
    } catch (error) {
      this.deps.post({ type: 'error', message: `Could not link session: ${errorMessage(error)}` });
    }
  }

  private buildReviewPrompt(): string {
    const selection = activeSelectionBlock();
    if (selection)
      return `Review this code. Lead with findings, then risks and test gaps.\n\n${formatContextBlocks([selection])}`;
    const file = activeFileBlock();
    if (file)
      return `Review this file. Lead with findings, then risks and test gaps.\n\n${formatContextBlocks([file])}`;
    return 'Review the current workspace changes. Start by inspecting the most relevant files or git diff. Lead with findings, then risks and test gaps.';
  }

  private async renameConversation(): Promise<void> {
    const conversation = this.deps.getActiveConv();
    const title = await vscode.window.showInputBox({
      prompt: 'Rename active conversation',
      value: isUntitled(conversation.title) ? '' : conversation.title,
      placeHolder: 'Conversation title',
      validateInput: (value) => (value.trim() ? undefined : 'Enter a title.'),
    });
    if (title === undefined) return;

    conversation.title = deriveTitle(title);
    // A name typed here is the owner's, so no automatic job may change it again.
    conversation.title_source = 'user';
    conversation.updatedAt = Date.now();
    this.deps.persistSession();
    this.deps.postSessionSync();
  }

  private async setCheckinReminder(): Promise<void> {
    return runCheckinReminderPicker(this.deps);
  }

  private async runChatMode(): Promise<void> {
    return runChatModePicker(this.deps, (event) => this.emitActivity(event));
  }

  private async chooseContext(): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: 'Current File',
          description: 'Use the active editor file as context.',
          command: 'forge.useCurrentFile',
        },
        {
          label: 'Selection',
          description: 'Use the current editor selection as context.',
          command: 'forge.useSelection',
        },
        {
          label: 'Open Tabs',
          description: 'Use all open editor tabs as context.',
          command: 'forge.useOpenTabs',
        },
        {
          label: 'Pick Files',
          description: 'Choose files to use as context.',
          command: 'forge.pickContextFiles',
        },
      ],
      { title: 'Forge: Add Context', placeHolder: 'Choose context for the next answer' },
    );
    if (pick) await vscode.commands.executeCommand(pick.command);
  }

  /** The owners throw; only this surface swallows into the webview. The notice
   *  is window-scoped: a paired chat that did not run it is just as affected. */
  private async runUnload(unload: () => Promise<string>): Promise<void> {
    try {
      // Ephemeral: a "model unloaded" line is transient status, not a record
      // the user needs to keep. The transport deletes it after the same delay
      // that governs command replies.
      this.emitActivity({ text: await unload(), ephemeral: true });
    } catch (err) {
      this.deps.post({ type: 'error', message: `Failed to unload: ${errorMessage(err)}` });
    }
  }

  /**
   * Runs a compaction. `auto: true` is the threshold-triggered path — the
   * caller decides whether to resume from the returned outcome.
   */
  async compact(options: { auto: boolean } = { auto: false }): Promise<CompactionOutcome> {
    return this.compactConversation(this.deps.getActiveConv().id, options);
  }

  /** Addressed entry point used by background request chains. */
  async compactConversation(
    conversationId: string,
    options: {
      auto: boolean;
      trigger?: CompactionTrigger;
      remoteOrigin?: { channel: string; chatId: string };
    } = { auto: false },
  ): Promise<CompactionOutcome> {
    return runCompaction(this.deps, conversationId, options);
  }
}
