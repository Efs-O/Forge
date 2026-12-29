/**
 * The contracts tab-level conversation actions are typed against, moved out
 * of `ConversationTabs` for its line limit: the deps bag every seam takes,
 * the active-conversation listener shape, and the lightweight subscriber
 * relay the class exposes. `ConversationTabs.ts` imports them back and
 * re-exports them, so every existing import path keeps working.
 */
import type { ForgeConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import type { SidebarRuntime } from './sessionTypes';
import type { CheckpointStack } from '../../checkpoint/CheckpointStack';
import type { IBackendPool } from '../../backend/BackendPool';
import type { ToolFailureTracker } from '../../tools/StripTools';
import type { AgentLoop, SidebarProviderEvents } from '../AgentLoop';
import type { RequestChainLifecycle } from '../RequestChainLifecycle';
import type { ArchivedSessions } from './ArchivedSessions';
import type { ConversationRetentionScheduler } from './ConversationRetentionScheduler';
import type { ToolRegistry } from '../../tools/ToolRegistry';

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

export type ActiveConversationListener = (conversationId: string) => void;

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
