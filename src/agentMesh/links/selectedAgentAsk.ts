import { randomUUID } from 'crypto';
import { agentTargetCatalog, type AgentTarget } from './agentTargets';
import type { AskAgentContext, AskAgentRequest, AskAgentServiceOptions } from './askAgentService';
import type { AskAgentResult } from './askAgentResult';
import type { AgentLink } from './chatAgentLinks';
import type { AskAgentRunResult } from './liveSessionDelivery';

function buildSelectedPrompt(
  request: AskAgentRequest,
  context: AskAgentContext,
  subject: string,
): string {
  const source = request.origin?.kind === 'owner' ? 'Owner message via Telegram' : 'Forge ask';
  return (
    `[${source} from chat "${context.conversation.title}" · ${context.conversation.id}]\n` +
    `Subject: ${subject}\n\n${request.message.trim()}\n\nReturn a concise answer for the Forge chat.`
  );
}

/** The selection notice the result carries: what the caller asked for and got. */
function selectionNotice(target: AgentTarget): string {
  if (target.kind === 'new_task' && target.agent === 'claude')
    return 'Requested a new Claude Code session; separate task session';
  if (target.kind === 'new_task')
    return `Requested Codex model ${target.model}, effort ${target.effort}; separate task session`;
  return `Selected ${target.agent} session; model and effort unknown`;
}

/** Explicit selections never mutate links, resume elsewhere, or write defaults. */
export async function askSelectedAgent(
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
): Promise<AskAgentResult> {
  context.signal.throwIfAborted();
  if (!request.targetId) throw new Error('Target id is required for selected agent ask.');
  const target = agentTargetCatalog.resolve(
    context.conversation.id,
    context.workspaceRoot,
    request.targetId,
    request,
  );
  if (target.agent !== request.agent)
    throw new Error('CLI target belongs to a different agent; nothing was sent.');
  const now = Date.now();
  const linked: AgentLink = {
    kind: target.agent,
    sessionId: target.sessionId ?? 'pending-codex-session',
    cwd: target.cwd,
    title: target.title,
    origin: 'user-set',
    linkedAt: now,
    lastUsedAt: now,
  };
  const subject = request.subject?.trim() ?? 'Selected agent task';
  const prompt = buildSelectedPrompt(request, context, subject);
  const accepted = (): void => context.onAccepted?.(linked);
  let sessionId = target.sessionId;
  let run: AskAgentRunResult;
  if (target.kind === 'existing_session') {
    if (!sessionId || !(await options.runtime.isLive(target.agent, linked)))
      throw new Error('Selected session is unavailable; nothing was sent. Discover targets again.');
    context.signal.throwIfAborted();
    run = await options.runtime.sendLive(
      target.agent,
      linked,
      prompt,
      context.signal,
      'ask',
      accepted,
      ...(request.origin ? [request.origin] : []),
    );
  } else if (target.agent === 'claude') {
    // Claude names its own session: a fresh UUID becomes its --session-id, so
    // the link carries that id instead of the Codex placeholder.
    const id = randomUUID();
    linked.sessionId = id;
    sessionId = id;
    run = await options.runtime.runHeadless({
      agent: 'claude',
      link: linked,
      prompt,
      createSessionId: id,
      sessionTitle: `Forge · ${context.conversation.title}`,
      signal: context.signal,
      onAccepted: accepted,
      onSessionId: (s) => {
        sessionId = s;
      },
    });
  } else {
    if (target.agent !== 'codex' || !target.model || !target.effort)
      throw new Error('Selected task has no supported model/effort; nothing was sent.');
    run = await options.runtime.runHeadless({
      agent: target.agent,
      link: linked,
      prompt,
      startNew: true,
      model: target.model,
      effort: target.effort,
      sessionTitle: target.title,
      signal: context.signal,
      onAccepted: accepted,
      onSessionId: (id) => {
        sessionId = id;
      },
    });
    if (run.status === 'completed' && !sessionId)
      throw new Error(
        `Selected ${target.agent === 'codex' ? 'Codex' : 'Claude'} task returned no session id; its reply was not accepted.`,
      );
  }
  const selection = selectionNotice(target);
  return {
    agent: target.agent,
    status: run.status,
    finalText: run.finalText,
    subject,
    sessionTitle: target.title,
    live: target.kind === 'existing_session',
    ...(run.error ? { error: run.error } : {}),
    ...(run.mayStillBeWorking ? { mayStillBeWorking: true } : {}),
    notice: `${selection}${sessionId ? ` <${sessionId}>` : ''}.\n`,
  };
}
