/**
 * What an answer path hands the sender wake (`senderWake.ts`). A leaf module:
 * the wake starts a direct ask, and the direct ask asks for a wake, so the
 * request's shape cannot live with either without an import cycle.
 */
import type { AgentSender } from './chatAgentLinks';
import type { DirectAskSender } from './directAgentTarget';

/** The identity of an exchange whose verdict a wake supersedes. */
export interface WakeExchange {
  exchangeId: string;
  workspace: string;
  conversation?: string;
  from: string;
  senderSessionId?: string;
  to?: string;
}

export interface SenderWakeRequest {
  asker: AgentSender;
  answerer: DirectAskSender;
  /** The wake turn's message: the words the live path would have sent. */
  message: string;
  exchanges: readonly WakeExchange[];
  /** The Forge chat that answered, when one did: it gets the notices, and an
   *  unattended chat's CLI policy applies to the wake. */
  conversationId?: string;
}

/** Never rejects: a wake that cannot happen leaves the answer retained. */
export type SenderWake = (request: SenderWakeRequest) => Promise<void>;

/** The role of a part that can ask for a wake; absent means answers stay
 *  retained. */
export interface SenderWakeHook {
  wakeSender?: SenderWake | undefined;
}

/** The first line of a single answer, in the wake as in the live delivery. */
export function repliedText(label: string, exchangeId: string, answer: string): string {
  return `${label} replied (exchange ${exchangeId}):\n\n${answer}`;
}

/** The wake a Forge chat's answer asks for. */
export function forgeChatWake(reply: {
  asker: AgentSender;
  conversationId: string;
  message: string;
  exchanges: readonly WakeExchange[];
}): SenderWakeRequest {
  return { ...reply, answerer: { kind: 'forge', sessionId: reply.conversationId } };
}
