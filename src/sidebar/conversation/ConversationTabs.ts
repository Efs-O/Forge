/**
 * Tab-level conversation actions: switch, close, restore.
 *
 * Split out of `SidebarProvider`. `ConversationOps` owns the pure state
 * transitions; this owns everything that has to happen around them — stopping a
 * turn, disposing checkpoints, republishing the UI, and offering to free VRAM.
 */

import * as vscode from 'vscode';
import type { ForgeConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import type { SidebarRuntime } from './sessionTypes';
import type { CheckpointStack } from '../../checkpoint/CheckpointStack';
import type { IBackendPool } from '../../backend/BackendPool';
import type { ToolFailureTracker } from '../../tools/StripTools';
import type { AgentLoop, SidebarProviderEvents } from '../AgentLoop';
import type { RequestChainLifecycle } from '../RequestChainLifecycle';
import { conversationModelName } from '../../chat/conversationModel';
import {
  opClearMessages,
  opArchiveLeastRecent,
  opCloseConversation,
  opDeleteConversation,
  opNewConversation,
  opSetActiveConversationModel,
  opSetConversationModel,
  opRenameConversation,
  opRestoreConversation,
  opSwitchConversation,
} from './ConversationOps';
import {
  createDefaultSession,
  deriveTitle,
  chatCapMessage,
  MAX_CONVERSATIONS,
  type ConversationRuntime,
  type TitleSource,
} from './sessionTypes';
import { getLogger } from '../../util/logger';
import { logDetachedRejection } from '../../util/detachedPromise';
import type { ArchivedSessions } from './ArchivedSessions';
import type { ConversationRetentionScheduler } from './ConversationRetentionScheduler';
import { persistedToRuntime } from './sessionPersistence';
import { TabModelRelease } from './TabModelRelease';
import { archiveExpiredConversation } from './ConversationTabRetention';
import { retainLiveMemoryKeys } from '../compaction/compactionWindow';
import type { ToolRegistry } from '../../tools/ToolRegistry';
import { forgetConversation, forgetIfDropped } from '../../agentMesh/links/chatAgentLinks';
import { deleteRequestDumps } from '../../sessions/requestDump';
import { confirmDraftClose, confirmDraftDeletion } from './conversationDraftDisposition';
import { resetConversationTabApprovals } from '../approval/ConversationTabApprovals';
import { repostPendingCheckpoint } from './ConversationTabCheckpoints';

const log = getLogger();

export interface ConversationTabsDeps {
  /** True while any conversation is streaming — clearing then would race it. */
  isStreaming: () => boolean;
  getConfig: () => ForgeConfig;
  getSidebar: () => SidebarRuntime;
  setSidebar: (next: SidebarRuntime) => void;
  setActiveModel: (name: string | null) => void;
  persistSession: () => void | Promise<boolean>;
  persistSidebar: (next: SidebarRuntime) => Promise<boolean>;
  postModels: () => void;
  postSessionSync: () => void;
  pool: IBackendPool;
  agentLoop: AgentLoop;
  requestChains: RequestChainLifecycle;
  checkpoints: CheckpointStack;
  failureTracker: ToolFailureTracker;
  toolRegistry: ToolRegistry;
  events: SidebarProviderEvents;
  post: (msg: HostToWebview) => void;
  baseOf: (id: string | null | undefined) => string | null;
  /**
   * Republishes models, session, and the context budget after a tab or model change.
   *
   * `pointerOnly` says the transcripts are untouched and only the active id
   * moved, so the session can be persisted as a single string instead of a
   * full 16 MB rebuild on the extension host.
   */
  refreshUi: (options?: { pointerOnly?: boolean; sessionPersisted?: boolean }) => void;
  isConversationEvictable: (id: string) => boolean;
  /**
   * The labels for what blocks archiving `id`, empty when nothing does.
   * Same source as `isConversationEvictable`, so a refusal names real reasons.
   */
  evictionBlockers: (id: string) => string[];
  isConversationDrafted: (id: string) => boolean | undefined;
  retention: ConversationRetentionScheduler;
  archivedSessions?: ArchivedSessions;
  liveMemoryKeys?: () => readonly string[];
}

type ActiveConversationListener = (conversationId: string) => void;

/** Lightweight subscriber relay for active-conversation changes; avoids adding to any `*Deps` bag. */
export class ConversationSwitchRelay {
  private readonly listeners = new Set<ActiveConversationListener>();

  subscribe(listener: ActiveConversationListener): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  emit(conversationId: string): void {
    for (const listener of this.listeners) listener(conversationId);
  }
}

export class ConversationTabs {
  private readonly release: TabModelRelease;
  private readonly switchRelay = new ConversationSwitchRelay();

  constructor(private readonly deps: ConversationTabsDeps) {
    this.release = new TabModelRelease(deps);
  }

  onActiveConversationChanged(listener: ActiveConversationListener): { dispose(): void } {
    return this.switchRelay.subscribe(listener);
  }

  /** The active conversation, healing the session if the id went stale. */
  active(): ConversationRuntime {
    const sidebar = this.deps.getSidebar();
    let conv = sidebar.conversations.find((c) => c.id === sidebar.activeConversationId);
    if (!conv && sidebar.conversations.length > 0) {
      conv = sidebar.conversations[0];
      sidebar.activeConversationId = conv.id;
    }
    if (!conv) {
      const fresh = createDefaultSession();
      this.deps.setSidebar(fresh);
      logDetachedRejection(this.deps.persistSession(), 'save chat state');
      conv = fresh.conversations[0];
    }
    return conv;
  }

  create(
    options: { activate?: boolean; workFolder?: string } = {},
  ): ConversationRuntime | undefined {
    const leavingId = this.deps.getSidebar().activeConversationId;
    if (options.activate !== false) this.deps.retention.markActivity(leavingId);
    // Pin the current selection onto the new tab. Left unpinned it tracked the
    // global default, so switching to another tab and back silently re-pointed
    // this one at that tab's model.
    let sidebar = this.deps.getSidebar();
    let result = opNewConversation(sidebar, this.deps.getConfig().active_model, options);
    if (result.atCap) {
      // Archive first, then persist the updated open set. Load-time dedupe in
      // sessionPersistence keeps the open copy if a crash splits those writes.
      const archived = this.archiveLeastRecent(sidebar, options);
      if (archived) {
        const evictedId = sidebar.conversations.find(
          (conversation) => !archived.conversations.some((open) => open.id === conversation.id),
        )?.id;
        sidebar = archived;
        this.deps.setSidebar(sidebar);
        if (evictedId) this.disposeEvictedConversation(evictedId, sidebar);
        result = opNewConversation(sidebar, this.deps.getConfig().active_model, options);
      }
    }
    if (result.atCap) {
      void vscode.window.showWarningMessage(chatCapMessage(this.capBlockers()));
      return undefined;
    }
    const created = result.sidebar.conversations.find((conv) => conv.id === result.newId);
    this.deps.setSidebar(result.sidebar);
    this.deps.retention.refresh();
    if (options.activate === false) {
      logDetachedRejection(this.deps.persistSession(), 'save chat state');
      this.deps.postSessionSync();
    } else {
      this.deps.failureTracker.reset(result.newId);
      this.deps.refreshUi();
      if (result.newId !== leavingId) this.emitConversationSwitched(result.sidebar);
    }
    log.debug('[ConversationTabs] new conversation tab');
    return created;
  }

  /** Empties the active conversation without closing its tab. */
  clearActive(): void {
    if (this.deps.isStreaming()) return;
    const conv = this.active();
    this.deps.toolRegistry.exfilTaint?.clearConversation(conv);
    // opClearMessages also drops the measured context counters, so the token
    // bar and the HalluMeter bridge fall back to 0 rather than describing a
    // transcript that no longer exists.
    opClearMessages(conv);
    this.deps.toolRegistry.lazyToolGroups?.deactivateConversation(conv.id);
    this.deps.failureTracker.reset(conv.id);
    this.deps.refreshUi();
  }

  /** A model chosen in the picker also re-pins the active conversation, so a
   *  failed CLI model is not silently retried while the header shows another. */
  async pinModel(name: string | null): Promise<void> {
    const conv = this.active();
    const outgoing = conversationModelName(this.deps.getConfig(), conv) ?? null;
    this.deps.setActiveModel(name);
    opSetActiveConversationModel(this.deps.getSidebar(), name);
    this.deps.refreshUi();
    // `max_simultaneous_models` is cross-conversation headroom (worker fleet,
    // delegation, a second tab). Swapping the model *within* one tab is not a
    // request for a second resident model: without this, picking a 27B while a
    // 12B was loaded spawned a second llama-server alongside it and OOM'd the
    // GPU, because the pool only evicts once every port is taken.
    if (outgoing) await this.release.releaseIfUnused(outgoing, name, conv.id);
  }

  /** Remote/addressed pin: preserve active sidebar focus and global default. */
  setModelById(id: string, name: string | null): boolean {
    const updated = opSetConversationModel(this.deps.getSidebar(), id, name);
    if (!updated) return false;
    if (id === this.deps.getSidebar().activeConversationId) this.deps.refreshUi();
    else {
      logDetachedRejection(this.deps.persistSession(), 'save chat state');
      this.deps.postSessionSync();
    }
    return true;
  }

  switch(id: string): void {
    const sidebar = this.deps.getSidebar();
    const leavingId = sidebar.activeConversationId;
    if (!sidebar.conversations.some((conversation) => conversation.id === id)) return;
    if (id !== leavingId) this.deps.retention.markActivity(leavingId);
    const result = opSwitchConversation(this.deps.getSidebar(), id);
    if (!result) return;
    this.deps.setSidebar(result.sidebar);
    if (id !== leavingId) this.deps.retention.markActivity(id);
    this.deps.retention.refresh();
    // No failure-tracker reset: a streak belongs to its conversation and
    // survives a switch away and back.
    // Without an archive, a switch changes only the active id and can use the
    // pointer-only save. Archiving also changes the open set and history.
    this.deps.refreshUi({ pointerOnly: true });
    this.emitConversationSwitched(result.sidebar);
  }

  private emitConversationSwitched(sidebar: SidebarRuntime): void {
    const active = sidebar.conversations.find((c) => c.id === sidebar.activeConversationId);
    this.deps.events.onConversationSwitched?.(
      conversationModelName(this.deps.getConfig(), active) ?? null,
      sidebar.activeConversationId,
    );
    if (sidebar.activeConversationId) this.switchRelay.emit(sidebar.activeConversationId);
  }

  async close(id: string): Promise<void> {
    const conv = this.deps.getSidebar().conversations.find((c) => c.id === id);
    if (!conv) return;
    const draft = this.deps.isConversationDrafted(id);
    if (!(await confirmDraftClose(conv.title, draft))) return;
    this.deps.retention.markActivity(id);
    const modelName = conv?.active_model;

    // Before the stop, as in delete(): a send still saving attachments or
    // checking admission has no turn to stop yet.
    this.deps.requestChains.invalidateConversation(id);
    await this.deps.agentLoop.stopStreamingIfNeeded(id);
    await this.deps.agentLoop.disposeConversation(id);
    await this.deps.checkpoints.disposeConversation(id);
    const currentSidebar = this.deps.getSidebar();
    const prevActiveId = currentSidebar.activeConversationId;
    const result = opCloseConversation(currentSidebar, id);
    if (!result) return;
    forgetIfDropped(id, result.sidebar);
    this.deps.setSidebar(result.sidebar);
    this.deps.failureTracker.reset(id);
    this.deps.refreshUi();
    this.deps.retention.refresh();
    if (result.newActiveId !== prevActiveId) this.emitConversationSwitched(result.sidebar);
    if (modelName) this.release.offerUnload(modelName);
  }

  /** Eviction keeps create/restore synchronous; begin scoped cleanup immediately. */
  private disposeEvictedConversation(id: string, remaining: SidebarRuntime): void {
    forgetIfDropped(id, remaining);
    void (async () => {
      await this.deps.agentLoop.stopStreamingIfNeeded(id);
      await this.deps.agentLoop.disposeConversation(id);
      // The checkpoint stack deliberately SURVIVES an archive. It is keyed by
      // conversationId, and an archived conversation keeps that id for life, so
      // the stack is not garbage — it is the Undo of a chat that is merely out
      // of sight. `restore()` re-posts its Keep/Undo bar; ✕ and Delete still
      // dispose it. Undo re-verifies every fingerprint before writing, so a chat
      // that sat archived while the workspace churned gets a refusal, not
      // corrupt bytes.
      // A closed conversation must not leave a streak behind: its id can never
      // be recorded again, so the entry would simply leak.
      this.deps.failureTracker.reset(id);
    })().catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.deps.post({
        type: 'error',
        message: `Could not fully clean up archived chat: ${detail}`,
      });
    });
  }

  /** Scheduler callback: re-read every mutable condition before archiving. */
  archiveExpired(id: string, expectedActivityAt: number): Promise<boolean> {
    return archiveExpiredConversation(this.deps, id, expectedActivityAt, (evictedId, remaining) =>
      this.disposeEvictedConversation(evictedId, remaining),
    );
  }

  refreshRetention = (): void => this.deps.retention.refresh();

  startRetention = (): void => this.deps.retention.start();

  disposeRetention = (): void => this.deps.retention.dispose();

  async setKeepOpen(id: string, keepOpen: boolean): Promise<void> {
    if (await this.deps.retention.setKeepOpen(id, keepOpen)) this.deps.postSessionSync();
  }
  async deleteConversation(id: string): Promise<void> {
    let sidebar = this.deps.getSidebar();
    if (!sidebar.history.some((item) => item.id === id)) {
      const row = this.deps.archivedSessions?.list().find((item) => item.id === id);
      if (row)
        sidebar = {
          ...sidebar,
          history: [
            ...sidebar.history,
            {
              id: row.id,
              title: row.title,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              messages: [],
              ...(row.active_model ? { active_model: row.active_model } : {}),
            },
          ],
        };
    }
    const conversation = sidebar.conversations.find((c) => c.id === id);
    const archived = sidebar.history.find((c) => c.id === id);
    const target = conversation ?? archived;
    if (!target) return;

    const draft = conversation ? this.deps.isConversationDrafted(id) : false;
    if (!(await confirmDraftDeletion(target.title, draft))) return;

    const choice = await vscode.window.showWarningMessage(
      `Permanently delete "${target.title}"? This conversation cannot be recovered.${draft ? ' Its unsent draft and attachments will also be discarded.' : ''}`,
      { modal: true },
      'Delete',
    );
    if (choice !== 'Delete') return;
    const modelName = conversation?.active_model;
    if (conversation) {
      this.deps.requestChains.invalidateConversation(id);
      await this.deps.agentLoop.stopStreamingIfNeeded(id);
      await this.deps.agentLoop.disposeConversation(id);
      await this.deps.checkpoints.disposeConversation(id);
    }
    const prevActiveId = sidebar.activeConversationId;
    const result = opDeleteConversation(sidebar, id);
    if (!('ok' in result)) return;
    await deleteRequestDumps(id);
    this.deps.archivedSessions?.purge(id);
    this.deps.toolRegistry.lazyToolGroups?.deactivateConversation(id);
    this.deps.setSidebar(result.sidebar);
    this.deps.failureTracker.reset(id);
    forgetConversation(id);
    this.deps.refreshUi();
    this.deps.retention.refresh();
    if (result.newActiveId !== prevActiveId) this.emitConversationSwitched(result.sidebar);
    if (modelName) this.release.offerUnload(modelName);
  }

  /**
   * Why no slot could be freed, as counts per reason — empty when a slot can.
   *
   * Aggregated over the open chats from the same signals the gate reads, so the
   * sentence cannot drift from the rule. A background open (`activate: false`)
   * excludes the visible chat from the candidate set exactly as
   * `archiveLeastRecent` does, and reports the cap when that leaves nothing.
   */
  capBlockers(_options: { activate?: boolean } = {}): string[] {
    const sidebar = this.deps.getSidebar();
    if (sidebar.conversations.length < MAX_CONVERSATIONS) return [];
    const counts = new Map<string, number>();
    if (!this.deps.retention.isEnabled()) counts.set('auto-archive is disabled', 1);
    for (const conversation of sidebar.conversations) {
      if (conversation.id === sidebar.activeConversationId) continue;
      const blockers = this.deps.evictionBlockers(conversation.id);
      if (blockers.length === 0 && this.deps.retention.isExpired(conversation)) return [];
      for (const label of blockers) counts.set(label, (counts.get(label) ?? 0) + 1);
      if (conversation.keep_open) counts.set('kept open', (counts.get('kept open') ?? 0) + 1);
      else if (this.deps.retention.isEnabled() && !this.deps.retention.isExpired(conversation))
        counts.set(
          'within the auto-archive grace period',
          (counts.get('within the auto-archive grace period') ?? 0) + 1,
        );
    }
    return [...counts].map(([label, count]) => `${count} ${label}`);
  }

  /**
   * Retitle a tab or a history row. `deriveTitle` caps the length as an
   * auto-derived name is, so a typed name cannot blow out its row; a blank
   * title is a no-op. `source` is `user` for the rename box, `auto` for the job.
   */
  rename(id: string, title: string, source: TitleSource = 'user'): void {
    if (!title.trim()) return;
    const sidebar = this.deps.getSidebar();
    if (!sidebar.history.some((item) => item.id === id)) {
      const row = this.deps.archivedSessions?.list().find((item) => item.id === id);
      if (row) {
        this.deps.archivedSessions?.rename(id, deriveTitle(title), source);
        this.deps.postSessionSync();
        return;
      }
    }
    const result = opRenameConversation(sidebar, id, deriveTitle(title), source);
    if (!('ok' in result)) return;
    this.deps.archivedSessions?.rename(id, deriveTitle(title), source);
    this.deps.setSidebar(result.sidebar);
    this.deps.refreshUi();
  }

  /**
   * Frees a slot at cap. A background open (remote, agent messaging) must not
   * archive the chat the user is looking at, which may hold an unsent draft.
   */
  private archiveLeastRecent(
    sidebar: SidebarRuntime,
    _options: { activate?: boolean },
  ): SidebarRuntime | undefined {
    return opArchiveLeastRecent(
      sidebar,
      (conversation) =>
        conversation.id !== sidebar.activeConversationId &&
        this.deps.retention.isExpired(conversation) &&
        conversation.keep_open !== true &&
        this.deps.isConversationEvictable(conversation.id),
    );
  }

  restore(id: string, options: { activate?: boolean } = {}): ConversationRuntime | undefined {
    let sidebar = this.deps.getSidebar();
    const leavingId = sidebar.activeConversationId;
    const leavingActive = options.activate !== false && leavingId !== id;
    if (leavingActive) {
      this.deps.retention.markActivity(leavingId);
      sidebar = this.deps.getSidebar();
    }
    if (!sidebar.history.some((item) => item.id === id)) {
      const stored = this.deps.archivedSessions?.read(id);
      if (stored)
        sidebar = { ...sidebar, history: [...sidebar.history, persistedToRuntime(stored)] };
    }
    const result = this.restoreWithCapEviction(sidebar, id, options);
    if (!result) return undefined;
    return this.finalizeRestoredTab(result.sidebar, id, options, leavingId);
  }

  private restoreWithCapEviction(
    sidebar: SidebarRuntime,
    id: string,
    options: { activate?: boolean },
  ) {
    let current = sidebar;
    let result = opRestoreConversation(current, id, options);
    if ('atCap' in result && result.atCap) {
      const archived = this.archiveLeastRecent(current, options);
      if (archived) {
        const evictedId = current.conversations.find(
          (conversation) => !archived.conversations.some((open) => open.id === conversation.id),
        )?.id;
        current = archived;
        this.deps.setSidebar(current);
        if (evictedId) this.disposeEvictedConversation(evictedId, current);
        result = opRestoreConversation(current, id, options);
      }
    }
    if ('atCap' in result && result.atCap) {
      void vscode.window.showWarningMessage(chatCapMessage(this.capBlockers(options)));
      return undefined;
    }
    if ('notFound' in result || !('ok' in result)) return undefined;
    return result;
  }

  private finalizeRestoredTab(
    nextSidebar: SidebarRuntime,
    id: string,
    options: { activate?: boolean },
    prevActiveId: string,
  ): ConversationRuntime | undefined {
    const restored = nextSidebar.conversations.find((conv) => conv.id === id);
    if (restored)
      this.deps.toolRegistry.exfilTaint?.hydrateConversation(restored, this.deps.toolRegistry);
    if (restored?.compaction && this.deps.liveMemoryKeys) {
      const retained = retainLiveMemoryKeys(restored.compaction, this.deps.liveMemoryKeys());
      if (retained) restored.compaction = retained;
    }
    this.deps.setSidebar(nextSidebar);
    this.deps.retention.markActivity(id);
    this.deps.retention.refresh();
    if (options.activate === false) {
      logDetachedRejection(this.deps.persistSession(), 'save chat state');
      this.deps.postSessionSync();
    } else {
      this.deps.refreshUi();
      if (nextSidebar.activeConversationId !== prevActiveId) {
        this.emitConversationSwitched(nextSidebar);
      }
    }
    repostPendingCheckpoint(this.deps.checkpoints, this.deps.post, id);
    this.deps.archivedSessions?.delete(id);
    return nextSidebar.conversations.find((conv) => conv.id === id);
  }

  /** Reset approvals for exactly this chat. It may be open, in recent history,
   *  or in the overflow archive; none of those cases may clear the active tab. */
  async resetApprovals(id: string): Promise<boolean> {
    return resetConversationTabApprovals(this.deps, id);
  }

  hasConversation(id: string): boolean {
    const sidebar = this.deps.getSidebar();
    if (
      sidebar.conversations.some((conversation) => conversation.id === id) ||
      sidebar.history.some((conversation) => conversation.id === id)
    ) {
      return true;
    }
    return this.deps.archivedSessions?.read(id) !== undefined;
  }

  /** `/unloadModel` for one tab — see `TabModelRelease.unloadModelOf`. */
  unloadModelOf(
    convId: string,
  ): Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }> {
    return this.release.unloadModelOf(convId);
  }
}
