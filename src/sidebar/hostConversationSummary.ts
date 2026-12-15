/** Project a stored conversation into the host-facing summary.
 * Include `titleSource` so external retitle jobs can determine rename eligibility, and
 * `originAgent`, `originChannel` and `openedBy` so `forge.sh who` can say who started or
 * opened a chat rather than only who named it.
 */
import type { ConversationRuntime } from './conversation/sessionTypes';
import type { ForgeConversationSummary } from './ForgeHostFacade';

export function summarizeConversation(
  conv: ConversationRuntime,
  archived: boolean,
  activeMs: number,
): ForgeConversationSummary {
  return {
    id: conv.id,
    title: conv.title,
    ...(conv.title_source ? { titleSource: conv.title_source } : {}),
    ...(conv.origin_agent ? { originAgent: conv.origin_agent } : {}),
    ...(conv.origin_channel ? { originChannel: conv.origin_channel } : {}),
    ...(conv.opened_by ? { openedBy: conv.opened_by } : {}),
    activeModel: conv.active_model ?? null,
    archived,
    updatedAt: conv.updatedAt,
    requestCount: conv.model_request_count ?? 0,
    toolCallCount: conv.tool_call_count ?? 0,
    compactCount: conv.compaction?.generation ?? 0,
    activeMs,
    clanker: conv.clanker === true,
  };
}
