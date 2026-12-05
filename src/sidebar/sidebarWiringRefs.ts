/**
 * The late-bound collaborator box `wireSidebar` fills in as it constructs.
 *
 * Several collaborators are configured with a callback that reaches a
 * collaborator built later — the budget publisher reads the send pipeline's
 * session logs, which does not exist yet when the publisher is built. The box
 * breaks that cycle: the callback holds the box, not the value, and
 * `requireRef` turns "read before it was wired" into an error naming the box.
 */

import type { CompactionDeps } from './compaction/CompactionService';
import type { ContextBudgetPublisher } from './ContextBudgetPublisher';
import type { ConversationRetentionScheduler } from './conversation/ConversationRetentionScheduler';
import type { ConversationTabs } from './conversation/ConversationTabs';
import type { SendPipeline } from './SendPipeline';
import type { SlashCommandHandler } from './SlashCommandHandler';
import type { SidebarPromptRouter } from './backgroundExitNotice';

/** Late-bound collaborators initialized in order during `wireSidebar()`. */
export interface WiredRefs {
  budget?: ContextBudgetPublisher;
  compactionDeps?: CompactionDeps;
  slashHandler?: SlashCommandHandler;
  send?: SendPipeline;
  tabs?: ConversationTabs;
  retention?: ConversationRetentionScheduler;
  promptRouter?: SidebarPromptRouter;
}

/** The collaborator a wiring callback needs, or an error naming what came too early. */
export function requireRef<T>(value: T | undefined, name: keyof WiredRefs): T {
  if (value === undefined) {
    throw new Error(`wireSidebar: "${name}" accessed before initialization`);
  }
  return value;
}
