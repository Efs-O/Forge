/**
 * The one `CompactionDeps` object every sidebar compaction path runs on.
 *
 * Split out of `sidebarWiring.ts`. The slash command, the post-turn trigger
 * (through the slash handler) and mid-turn compaction all compact through this
 * same object, so what a compaction can see and what it can write is decided in
 * one place.
 */

import { opResetReportedContext } from './conversation/ConversationOps';
import { snapshotRepoState } from './repoSnapshot';
import { listMemoryKeys } from '../tools/memoryTools';
import { conversationModelName } from '../chat/conversationModel';
import { resolveRequestModel } from '../config/ConfigResolver';
import { reasoningReserve } from '../util/contextBudget';
import { requireRef, type WiredRefs } from './sidebarWiringRefs';
import type { CompactionDeps } from './compaction/CompactionService';
import type { ContextBudgetPublisher } from './ContextBudgetPublisher';
import type { ElapsedTimeNote } from '../agent/elapsedTimeNote';
import type { createCompactionCounter } from './compaction/compactionCounter';
import type { AgentLoop } from './AgentLoop';
import type { SidebarHost, SidebarParts } from './sidebarWiring';

export function wireCompactionDeps(options: {
  host: SidebarHost;
  parts: SidebarParts;
  refs: WiredRefs;
  budget: ContextBudgetPublisher;
  agentLoop: AgentLoop;
  compactionCounter: ReturnType<typeof createCompactionCounter>;
  elapsedTimeNote: ElapsedTimeNote;
}): CompactionDeps {
  const { host, parts, refs, budget, agentLoop, compactionCounter, elapsedTimeNote } = options;
  const { workspaceState } = parts;
  return {
    ...(parts.toolRegistry.lazyToolGroups
      ? { lazyToolGroups: parts.toolRegistry.lazyToolGroups }
      : {}),
    post: host.post,
    getConversation: (conversationId) =>
      host.getSidebar().conversations.find((conv) => conv.id === conversationId),
    persistSession: host.persistSession,
    postSessionSync: host.postSessionSync,
    invalidateExactTokenBudget: (conv) => opResetReportedContext(conv),
    postTokenBudget: (conv) => budget.publish(conv),
    logCompaction: (conv, entry) =>
      requireRef(refs.send, 'send').sessionLogs.logCompaction(conv.id, entry),
    logCompactionAttempt: (conv, entry) =>
      requireRef(refs.send, 'send').sessionLogs.logCompactionAttempt(conv.id, entry),
    compactionMetrics: (conv) => {
      const { max } = budget.snapshot(conv);
      const config = host.getConfig();
      const at = config.auto_compact?.at;
      const modelName = conversationModelName(config, conv);
      const model = modelName ? resolveRequestModel(config, modelName) : undefined;
      const reserve = model ? reasoningReserve(model) : 0;
      return {
        max,
        reasoningReserve: reserve,
        outputLimitTokens: model?.sampling?.max_tokens ?? 0,
        ...(at !== undefined ? { threshold: at } : {}),
      };
    },
    tokenCountMode: compactionCounter.mode,
    tokenCountEndpoint: compactionCounter.endpoint,
    countTokens: compactionCounter.count,
    runPromptToMarkdown: (text, conversationId, options) =>
      agentLoop.runPromptToMarkdown(text, conversationId, options),
    currentLocalTime: () => new Date().toLocaleString(),
    isStreaming: (conversationId) => agentLoop.isStreamingConv(conversationId),
    beginCompaction: (convId) => agentLoop.beginBackgroundWork(convId),
    snapshotRepoState,
    listMemoryKeys: () => listMemoryKeys(workspaceState),
    emitCompactionEvent: (event) => {
      for (const listener of requireRef(refs.slashHandler, 'slashHandler').compactionListeners) {
        listener(event);
      }
    },
    // A compaction drops Forge's internal notes from the summary, so the
    // elapsed-time clock restarts from here or a long task could read for
    // another hour unnoticed. Only a COMMITted compaction reaches this dep.
    onCompacted: (conversationId) => elapsedTimeNote.compacted(conversationId),
  };
}
