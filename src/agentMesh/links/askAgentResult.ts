import { agentDisplayName, type AgentKind } from './chatAgentLinks';
import type { AskAgentRunResult } from './liveSessionDelivery';

export interface AskAgentResult {
  agent: AgentKind;
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  finalText: string;
  sessionTitle: string;
  subject: string;
  /** Delivered through a session that is still running here, so its later edits
   *  fall outside this ask's checkpoint. */
  live: boolean;
  /** The answer went into a chat the owner has open — an Antigravity IDE
   *  conversation — written by a one-shot CLI run that has already exited.
   *  Neither the `live` note nor the "a new background session answered" clause
   *  describes that case, so this names it instead of picking the wrong one. */
  ownerChat?: boolean;
  error?: string;
  mayStillBeWorking?: boolean;
  notice?: string;
}

const LIVE_SESSION_NOTE =
  '\n\nEdits this live session makes after its reply are outside this ask’s checkpoint.';

/** The tool-facing answer: the run result, plus the notice that tells the
 *  asking chat what the route actually did. Every route of
 *  `askAgentSessionRoutes.ts` and the Antigravity IDE route of
 *  `antigravityIdeAsk.ts` answer through here, so a route that wants to say
 *  more than the run itself says it in `notice`, never by rewriting the reply. */
export function structuredAskResult(
  agent: AgentKind,
  subject: string,
  sessionTitle: string,
  result: AskAgentRunResult,
  live: boolean,
  notice?: string,
): AskAgentResult {
  return {
    agent,
    subject,
    sessionTitle,
    status: result.status,
    finalText: result.finalText,
    live,
    ...(result.error ? { error: result.error } : {}),
    ...(result.mayStillBeWorking ? { mayStillBeWorking: true } : {}),
    ...(notice ? { notice } : {}),
  };
}

/** Render the structured ask outcome for the model-facing tool result. */
export function renderAskAgentResult(result: AskAgentResult): string {
  const label = agentDisplayName(result.agent);
  if (result.status === 'cancelled') {
    // BL-076: a stopped copilot or antigravity ask may already have changed
    // files, so its finalize notice must not be dropped along with the answer.
    const body =
      result.live && result.mayStillBeWorking
        ? `Forge stopped waiting for ${label}; its session may still be working. The ask was not resumed elsewhere.`
        : `Stopped the ${label} ask before it returned a reply.`;
    return `${result.notice ?? ''}${body}`;
  }
  if (result.status !== 'completed')
    // The lead that got here still matters when the answer failed: it is what
    // tells the owner the ask was resumed headlessly, or that the resumed
    // session needs unlinking, instead of a bare error they cannot act on.
    return `${result.notice ? `${result.notice}\n\n` : ''}Error: ${label} could not answer: ${result.error ?? (result.finalText || 'unknown failure')}`;
  const note = result.live ? LIVE_SESSION_NOTE : '';
  return `${result.notice ?? ''}**Asked ${label} (${result.sessionTitle}):** ${result.subject}\n\n**${label} says:**\n\n${result.finalText.trim()}${note}`;
}

export interface AskStartedTarget {
  sessionId?: string;
  title?: string;
  startingNew?: boolean;
}

/** What `ask_agent` returns once the ask is running in the background. */
export function renderAskStarted(
  agent: AgentKind,
  exchangeId: string,
  target?: AskStartedTarget,
): string {
  const body = `Asked ${agentDisplayName(agent)} (exchange ${exchangeId}). Its reply will arrive as a message in this chat; carry on with the rest of the task.`;
  if (target?.sessionId) {
    // The id prints once: `title id` when a distinct title exists, the id alone
    // otherwise — an unrecorded session fell back to the id and printed it twice.
    const label =
      target.title && target.title !== target.sessionId
        ? `${target.title} ${target.sessionId}`
        : target.sessionId;
    return `resuming ${label}\n${body}`;
  }
  if (target?.startingNew) {
    return `starting a new ${agent} session (this chat had no link)\n${body}`;
  }
  return body;
}

/** What `ask_agent` returns when its distinct ask is queued behind another. */
export function renderAskQueued(
  agent: AgentKind,
  exchangeId: string,
  afterExchangeId: string,
): string {
  return `Asked ${agentDisplayName(agent)} (exchange ${exchangeId}); it starts when exchange ${afterExchangeId} finishes. Its reply will arrive as a message in this chat; carry on with the rest of the task.`;
}

/** A second ask to an agent that has not replied yet: nothing was sent. */
export function renderAskStillPending(agent: AgentKind, exchangeId: string, age: string): string {
  const label = agentDisplayName(agent);
  return `${label} is still working on exchange ${exchangeId} (asked ${age} ago); nothing new was sent. Its reply will arrive as a message: do not ask again. Carry on, or end your turn if you cannot continue without it.`;
}

/** The chat message that carries a background ask's outcome to the asking chat. */
export function renderAskReplyMessage(exchangeId: string, result: AskAgentResult): string {
  const label = agentDisplayName(result.agent);
  const subject = result.subject ? `: ${result.subject}` : '';
  // A live session needs no clause; neither does an IDE chat, which is the
  // owner's own chat even though the run that wrote it was a one-shot process.
  const background =
    result.live || result.ownerChat
      ? ''
      : `; a new background ${label} session answered, not a session the owner has open`;
  const heading =
    result.status === 'completed'
      ? `**${label} replied** (ask_agent exchange ${exchangeId}${subject}${background})`
      : `**${label} did not reply** (ask_agent exchange ${exchangeId}${subject})`;
  const body =
    result.status === 'completed'
      ? `${result.notice ?? ''}${result.finalText.trim()}${result.live ? LIVE_SESSION_NOTE : ''}`
      : renderAskAgentResult(result);
  return `${heading}\n\n${body}`;
}
