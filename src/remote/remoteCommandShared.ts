import type { RemoteChannel } from './types';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import type { RemoteRequestStore } from './RemoteRequestStore';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';

/**
 * Helpers shared by more than one remote-command module. Kept in their own file
 * so the command-family modules never import each other (no new value cycles).
 */

/** Best-effort edit of a progress message; silently skipped when unsupported. */
export async function editProgress(
  channel: RemoteChannel,
  chatId: string,
  messageId: string | undefined,
  text: string,
): Promise<void> {
  if (!messageId || !channel.editMessage) return;
  await channel.editMessage(chatId, messageId, text).catch((error: unknown) => {
    getLogger().warn(`[remote] could not edit a progress message: ${describeError(error)}`);
  });
}

/**
 * Why a destructive command must wait: an active request chain, a live stream,
 * a pending approval, or queued remote work would be orphaned by an unload, a
 * restart or a window reload. Returns `undefined` when the window is idle.
 *
 * Takes the two fields it reads rather than the whole command context, so the
 * workspace switch — which has a narrower context slice — can ask the same
 * question without pretending to have fields it does not have.
 */
export function globalBusyReason(context: {
  host: ForgeHostFacade;
  store: RemoteRequestStore;
}): string | undefined {
  const status = context.host.status();
  if (
    status.requestChains.length ||
    status.streamingConversationIds.length ||
    status.pendingApproval
  ) {
    return 'Forge is busy; wait for requests, streams, and approvals to finish';
  }
  return context.store.queued().length > 0 ? 'Forge has queued remote requests' : undefined;
}

/** Reports work a transport stop would cut: bound conversations and queued
 * prompts across all channels, since `stopActive()` stops every transport.
 * This is narrower than `globalBusyReason` for new-window switches; replace
 * still checks all work because it reloads the whole window.
 */
export function transportsBusyReason(context: {
  host: ForgeHostFacade;
  store: RemoteRequestStore;
  workspaceId: string;
}): string | undefined {
  const bound = new Set(
    context.store
      .bindingsForWorkspace(context.workspaceId)
      .map((binding) => binding.conversationId),
  );
  const status = context.host.status();
  const stopped =
    status.streamingConversationIds.some((id) => bound.has(id)) ||
    status.requestChains.some((chain) => bound.has(chain.conversationId)) ||
    // An approval with no conversation is not attributable, so it counts: a
    // switch that drops it leaves a tool waiting for an answer nobody can give.
    (status.pendingApproval !== undefined &&
      (!status.pendingApproval.conversationId || bound.has(status.pendingApproval.conversationId)));
  if (stopped) return 'Forge remote has conversations answering on these transports';
  return context.store.queued().length > 0
    ? 'Forge remote has queued prompts waiting on these transports'
    : undefined;
}
