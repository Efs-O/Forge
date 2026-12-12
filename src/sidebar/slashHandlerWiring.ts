/**
 * How the sidebar's `SlashCommandHandler` is configured.
 *
 * Split out of `sidebarWiring.ts`. The handler owns the slash commands; this
 * file owns what it is handed — the shared compaction deps, the host actions a
 * command can ask for, and the two callbacks that reach collaborators built
 * after it (`tabs` for `/reset-approvals`, `send` for the manual-compaction
 * resume) through the late-bound `refs` box.
 */

import { logDetachedRejection } from '../util/detachedPromise';
import { runManualCompactResume } from './compaction/compactionPolicy';
import { requireRef, type WiredRefs } from './sidebarWiringRefs';
import type { CompactionDeps } from './compaction/CompactionService';
import type { AgentLoop } from './AgentLoop';
import { SlashCommandHandler } from './SlashCommandHandler';
import type { SidebarHost, SidebarParts } from './sidebarWiring';

export function wireSlashHandler(options: {
  host: SidebarHost;
  parts: SidebarParts;
  refs: WiredRefs;
  compactionDeps: CompactionDeps;
  agentLoop: AgentLoop;
}): SlashCommandHandler {
  const { host, parts, refs, compactionDeps, agentLoop } = options;
  return new SlashCommandHandler({
    ...compactionDeps,
    getConfig: host.getConfig,
    ...(parts.workspaceRoot ? { workspaceRoot: parts.workspaceRoot } : {}),
    ...(parts.getConfigPath ? { getConfigPath: parts.getConfigPath } : {}),
    unloadModels: host.unloadModels,
    unloadActiveModel: host.unloadActiveModel,
    pool: parts.pool,
    modelLogFollowers: parts.modelLogFollowers,
    events: parts.events,
    reindexCodebase: host.reindexCodebase,
    newConversation: host.newConversation,
    clearMessages: host.clearMessages,
    submitPrompt: host.submitPrompt,
    undo: host.undo,
    keep: host.keep,
    getActiveConv: host.getActive,
    getConversations: () => {
      const sidebar = host.getSidebar();
      return [...sidebar.conversations, ...sidebar.history];
    },
    incompleteTurnReason: (conversationId) => agentLoop.incompleteTurnReason(conversationId),
    isStreamingConv: (conversationId) => agentLoop.isStreamingConv(conversationId),
    resumeAfterManualCompact: (conversationId, reason) =>
      runManualCompactResume(
        {
          post: host.post,
          send: async (text, convId, options) => {
            await requireRef(refs.send, 'send').send(text, undefined, convId, options);
          },
        },
        conversationId,
        reason,
      ),
    toggleClanker: (conversationId) => {
      const on = !agentLoop.getClankerMode(conversationId);
      // The queue writes the chat's record; this save is the only one a toggle gets.
      agentLoop.setClankerMode(conversationId, on);
      logDetachedRejection(host.persistSession(conversationId), 'save chat state');
      return on;
    },
    setClankerMode: (conversationId, on) => {
      agentLoop.setClankerMode(conversationId, on);
      logDetachedRejection(host.persistSession(conversationId), 'save chat state');
    },
    resetApprovals: (conversationId) =>
      requireRef(refs.tabs, 'tabs').resetApprovals(conversationId),
  });
}
