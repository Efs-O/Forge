/**
 * How the sidebar's `ContextBudgetPublisher` is configured.
 *
 * Split out of `sidebarWiring.ts`. The publisher owns reading the ctx bar and
 * deciding when a conversation is over budget; this file owns the three ways it
 * asks for a compaction — at admission, automatically after a turn, and
 * manually — each of which routes to the slash handler through the late-bound
 * `refs` box, because the handler is built after the publisher.
 */

import { ContextBudgetPublisher } from './ContextBudgetPublisher';
import { logDetachedRejection } from '../util/detachedPromise';
import { runAddressedAutoCompact } from './compaction/autoCompactionPolicy';
import { requireRef, type WiredRefs } from './sidebarWiringRefs';
import type { AgentLoop } from './AgentLoop';
import type { RequestChainLifecycle } from './RequestChainLifecycle';
import type { SidebarHost } from './sidebarWiring';

export function wireContextBudget(options: {
  host: SidebarHost;
  refs: WiredRefs;
  agentLoop: AgentLoop;
  requestChains: RequestChainLifecycle;
}): ContextBudgetPublisher {
  const { host, refs, agentLoop, requestChains } = options;
  return new ContextBudgetPublisher({
    getConfig: host.getConfig,
    getSidebar: host.getSidebar,
    post: host.post,
    baseOf: host.baseOf,
    admissionCompact: (conv) =>
      requireRef(refs.slashHandler, 'slashHandler').compactConversation(conv.id, {
        auto: true,
        trigger: 'admission',
      }),
    autoCompact: (conv, chain) =>
      runAddressedAutoCompact(
        {
          post: host.post,
          requestChains,
          compact: (conversationId) =>
            requireRef(refs.slashHandler, 'slashHandler').compactConversation(conversationId, {
              auto: true,
              trigger: 'auto',
            }),
          incompleteTurnReason: (conversationId) => agentLoop.incompleteTurnReason(conversationId),
          resumeEnabled: () => host.getConfig().auto_compact?.resume !== false,
        },
        conv,
        chain,
      ),
    manualCompact: () =>
      logDetachedRejection(
        requireRef(refs.slashHandler, 'slashHandler').handle('compact'),
        'sidebar: run manual compaction',
      ),
    incompleteTurnReason: (convId) => agentLoop.incompleteTurnReason(convId),
  });
}
