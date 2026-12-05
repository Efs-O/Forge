/**
 * How the sidebar's `SendPipeline` is configured.
 *
 * Split out of `sidebarWiring.ts`. The pipeline owns turning a prompt into a
 * turn; this file owns the reads it needs from the rest of the sidebar,
 * including the budget publisher's post-turn and admission checks and the
 * retention scheduler it marks active (built after it, so read through
 * `refs`).
 */

import { withResumedRunReconciliation } from '../jobs/resumedRun';
import type { AgentLoop } from './AgentLoop';
import type { ContextBudgetPublisher } from './ContextBudgetPublisher';
import type { MidTurnInbox } from '../agent/MidTurnInbox';
import type { RequestChainLifecycle } from './RequestChainLifecycle';
import { SendPipeline } from './SendPipeline';
import type { WiredRefs } from './sidebarWiringRefs';
import type { SidebarHost, SidebarParts } from './sidebarWiring';

export function wireSendPipeline(options: {
  host: SidebarHost;
  parts: SidebarParts;
  refs: WiredRefs;
  agentLoop: AgentLoop;
  requestChains: RequestChainLifecycle;
  budget: ContextBudgetPublisher;
  midTurnInbox: MidTurnInbox;
}): SendPipeline {
  const { host, parts, refs, agentLoop, requestChains, budget, midTurnInbox } = options;
  return new SendPipeline({
    getConfig: host.getConfig,
    getSidebar: host.getSidebar,
    getActive: host.getActive,
    agentLoop,
    requestChains,
    events: parts.events,
    post: host.post,
    persistSession: host.persistSession,
    onConversationActivity: (id) => refs.retention?.markActivity(id),
    postSessionSync: host.postSessionSync,
    evaluateAfterTurn: withResumedRunReconciliation(budget),
    evaluateAtAdmission: (conv) => budget.evaluateAtAdmission(conv),
    resetContextWarning: (conversationId) => budget.resetWarning(conversationId),
    attachmentStore: parts.attachmentStore,
    midTurnInbox,
  });
}
