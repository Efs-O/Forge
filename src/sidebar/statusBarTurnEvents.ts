/** Wires status-bar and turn-counter events; session-time callbacks are thunks because extension setup replaces their initial no-ops. */
import type { SidebarProviderEvents } from './AgentLoop';

export interface StatusBarTurnEventDeps {
  /** The backend-state indicator. */
  statusBar: {
    setGenerating: (modelName?: string | null) => void;
    setReady: (modelName?: string | null) => void;
    setStopped: (modelName?: string | null) => void;
    setError: (message: string) => void;
  };
  /** The model pool: the ready/stopped decision, and its model-in-use listener. */
  pool: { isAnyReady: () => boolean; announceModelInUse: (modelName: string) => void };
  /** Per-chat notification budget, reset at turn start. */
  userNotifications: { resetTurn: (conversationId: string | undefined) => void };
  /** Models with a turn in flight, keyed by conversation. */
  activeTurnModels: Map<string, string>;
  /** Reads the reassigned `let` at call time; see the file comment. */
  followSessionTime: (conversationId: string | undefined) => void;
  refreshSessionTime: () => void;
}

export function buildStatusBarTurnEvents(deps: StatusBarTurnEventDeps): SidebarProviderEvents {
  const { statusBar, pool, userNotifications, activeTurnModels } = deps;
  return {
    onGenerationStarted: (modelName, conversationId) => {
      if (modelName && conversationId) activeTurnModels.set(conversationId, modelName);
      statusBar.setGenerating(modelName);
      // After `activeTurnModels` is set: the Monitor this opens lists a cloud model by it.
      if (modelName && conversationId) pool.announceModelInUse(modelName);
      // Turn START, not end: a cancelled or thrown turn never reaches its end,
      // and a leaked counter would silently mute the agent from then on.
      // Unconditional, including the no-conversation key: a conversation-less
      // turn still charges that bucket (notify_user from a /compact summary,
      // send_file with no chat bound), so guarding this call on a defined id
      // would let that budget fill once and never drain again.
      userNotifications.resetTurn(conversationId);
      // The bar follows the chat that just started, so a chat run in the
      // background (`forge.sh --new`) is the one it shows.
      if (conversationId !== undefined) deps.followSessionTime(conversationId);
      deps.refreshSessionTime();
    },
    onGenerationFinished: (modelName, conversationId) => {
      if (conversationId) activeTurnModels.delete(conversationId);
      if (pool.isAnyReady()) statusBar.setReady(modelName);
      else statusBar.setStopped(modelName);
      deps.refreshSessionTime();
    },
    onBackendError: (message) => statusBar.setError(message),
    onBackendReady: (modelName) => statusBar.setReady(modelName),
    onConversationSwitched: (modelName) => {
      if (pool.isAnyReady()) statusBar.setReady(modelName);
      else statusBar.setStopped(modelName);
      // Picking a chat is the user saying which one they want to see.
      deps.followSessionTime(undefined);
      deps.refreshSessionTime();
    },
  };
}
