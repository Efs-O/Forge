import type { ForgeHostStatus } from '../../sidebar/ForgeHostFacade';
import type { ForgeExchange } from '../../sidebar/conversation/sessionProjections';
import { busSenderKindSchema } from '../links/chatAgentLinks';
import { parseForgeInboundPrompt } from './busContent';

export interface ChatTargetSelection {
  conversationId?: string;
  toRunning?: boolean;
}

export type ChatTargetResult =
  | { ok: true; conversationId: string; title: string }
  | { ok: false; status?: 400 | 404 | 409; error: string };

/** How many recent exchanges per conversation are searched for the sender. */
export const BUS_TARGET_SCAN = 200;

/**
 * The open chat already holding a prompt from `from`, most recently updated first, or
 * undefined. The READ routes (`/agent/status`, `/agent/view`) use this directly: unlike
 * delivery, reading must never fall back to the active chat (AGENT_BUS_STATUS_VIEW_PLAN §4.1).
 */
export function senderConversation(
  from: string,
  status: Pick<ForgeHostStatus, 'conversations'>,
  exchanges: (conversationId: string) => ForgeExchange[],
  hasSenderLink?: (conversationId: string, sender: string) => boolean,
): string | undefined {
  const sender = from.trim().toLowerCase();
  const candidates = status.conversations
    .filter((conv) => !conv.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const conv of candidates) {
    // The title covers a chat the sender started whose early prompts a
    // compaction has since folded into a summary.
    const fromSender =
      conv.title.toLowerCase().startsWith(`${sender}: `) ||
      hasSenderLink?.(conv.id, sender) === true ||
      exchanges(conv.id).some(
        (exchange) => parseForgeInboundPrompt(exchange.prompt)?.from.toLowerCase() === sender,
      );
    if (fromSender) return conv.id;
  }
  return undefined;
}

/** Route to the most recently updated open conversation already addressed by the sender, else active.
 * Recompute from current conversations; skip archived chats and count answered prompts.
 */
export function busTargetConversation(
  from: string | undefined,
  status: Pick<ForgeHostStatus, 'activeConversationId' | 'conversations'>,
  exchanges: (conversationId: string) => ForgeExchange[],
): string {
  if (!from) return status.activeConversationId;
  if (isAgentKindName(from)) return status.activeConversationId;
  return senderConversation(from, status, exchanges) ?? status.activeConversationId;
}

function isAgentKindName(from: string): boolean {
  return busSenderKindSchema.safeParse(from.trim().toLowerCase()).success;
}
