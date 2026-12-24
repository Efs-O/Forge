import { randomUUID } from 'crypto';
import { getLogger } from '../../util/logger';
import {
  agentTargetCatalog,
  formatRediscoveryMiss,
  rediscoverTarget,
  type AgentTarget,
} from './agentTargets';
import type { AskAgentContext, AskAgentRequest, AskAgentServiceOptions } from './askAgentService';
import type { AskAgentResult } from './askAgentResult';
import { agentDisplayName, type AgentKind, type AgentLink } from './chatAgentLinks';
import { listSessions, recordSession } from './chatAgentSessions';
import { deliverExplicitSession } from './explicitSessionDelivery';
import type { AskAgentRunResult, AskAgentRuntime } from './liveSessionDelivery';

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
  if (target.kind === 'new_task' && target.agent === 'antigravity')
    // Its model and effort come from `agent_bus` unless the row carries them, so
    // the notice names only what the row actually proves.
    return `Requested an Antigravity task${
      target.model ? ` on ${target.model}` : ''
    }; separate task session`;
  if (target.kind === 'new_task')
    return `Requested Codex model ${target.model}, effort ${target.effort}; separate task session`;
  return `Selected ${target.agent} session; model and effort unknown`;
}

/**
 * The Antigravity task run: it names its own session, so no minted id is passed
 * as its `--session-id` — the same reason the inline path skips one for it — and
 * model and effort are optional, because `runHeadless` resolves both from
 * `agent_bus`. A row carrying neither is usable rather than refused, which is the
 * whole point: the list has no discovery command to offer a pair. The link gets a
 * UUID of antigravity's own shape until the driver reports the real one.
 */
async function runAntigravityTask(
  runtime: AskAgentRuntime,
  link: AgentLink,
  prompt: string,
  target: AgentTarget,
  signal: AbortSignal,
  accepted: () => void,
): Promise<{ run: AskAgentRunResult; sessionId: string | undefined }> {
  link.sessionId = randomUUID();
  // Only what the driver reports counts as the session: the UUID above is a shape
  // placeholder for `onAccepted`, and printing it as the answer would name a session
  // nothing ever created.
  let reported: string | undefined;
  const run = await runtime.runHeadless({
    agent: 'antigravity',
    link,
    prompt,
    startNew: true,
    ...(target.model ? { model: target.model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    sessionTitle: target.title,
    signal,
    onAccepted: accepted,
    onSessionId: (id) => {
      link.sessionId = id;
      reported = id;
    },
  });
  return { run, sessionId: reported };
}

/**
 * A task run that finished without reporting the session it started cannot be
 * linked or resumed, so its reply is refused rather than accepted under a
 * placeholder id. Both task agents read this, so neither can quietly drift.
 */
function requireReportedSession(
  agent: AgentKind,
  run: AskAgentRunResult,
  sessionId: string | undefined,
): void {
  if (run.status !== 'completed' || sessionId) return;
  throw new Error(
    `Selected ${agentDisplayName(agent)} task returned no session id; its reply was not accepted.`,
  );
}

/**
 * The Codex task run. A Codex target is the one row that must carry a model and
 * an effort: discovery hands the pair to the list, and nothing else can produce
 * it, so a row missing either is refused rather than sent with a guess.
 */
async function runCodexTask(
  runtime: AskAgentRuntime,
  link: AgentLink,
  prompt: string,
  target: AgentTarget,
  signal: AbortSignal,
  accepted: () => void,
): Promise<{ run: AskAgentRunResult; sessionId: string | undefined }> {
  if (target.agent !== 'codex' || !target.model || !target.effort)
    throw new Error('Selected task has no supported model/effort; nothing was sent.');
  let sessionId: string | undefined;
  const run = await runtime.runHeadless({
    agent: target.agent,
    link,
    prompt,
    startNew: true,
    model: target.model,
    effort: target.effort,
    sessionTitle: target.title,
    signal,
    onAccepted: accepted,
    onSessionId: (id) => {
      sessionId = id;
    },
  });
  return { run, sessionId };
}

async function resolveSelectedTarget(
  targetId: string,
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
): Promise<AgentTarget> {
  try {
    return agentTargetCatalog.resolve(
      context.conversation.id,
      context.workspaceRoot,
      targetId,
      request,
    );
  } catch (error) {
    const rediscovered = await rediscoverTarget(
      options.getConfig(),
      context.conversation.id,
      context.workspaceRoot,
      targetId,
      request.agent,
      context.signal,
      listSessions(context.conversation),
    );
    if (!rediscovered.target) {
      if (rediscovered.errors.length === 0) throw error;
      throw new Error(formatRediscoveryMiss(error, rediscovered.errors));
    }
    getLogger().info(
      `ask_agent resolved target ${JSON.stringify({
        resolvedFrom: 'rediscovered',
        kind: rediscovered.target.kind,
        agent: rediscovered.target.agent,
        targetId,
      })}`,
    );
    return rediscovered.target;
  }
}

async function runNewTaskTarget(
  target: AgentTarget,
  linked: AgentLink,
  prompt: string,
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
  accepted: () => void,
): Promise<{ run: AskAgentRunResult; sessionId: string | undefined; confirmed: boolean }> {
  if (target.agent === 'claude') {
    const id = randomUUID();
    linked.sessionId = id;
    let sessionId: string = id;
    let confirmed = false;
    const claudeTitle = request.subject?.trim()
      ? `Forge · ${request.subject.trim()}`
      : `Forge · ${context.conversation.title}`;
    const run = await options.runtime.runHeadless({
      agent: 'claude',
      link: linked,
      prompt,
      createSessionId: id,
      sessionTitle: claudeTitle,
      signal: context.signal,
      onAccepted: accepted,
      onSessionId: (s) => {
        sessionId = s;
        confirmed = true;
      },
    });
    return { run, sessionId, confirmed };
  }
  const task =
    target.agent === 'antigravity'
      ? await runAntigravityTask(options.runtime, linked, prompt, target, context.signal, accepted)
      : await runCodexTask(options.runtime, linked, prompt, target, context.signal, accepted);
  requireReportedSession(target.agent, task.run, task.sessionId);
  return { run: task.run, sessionId: task.sessionId, confirmed: Boolean(task.sessionId) };
}

/** Explicit selections never mutate links, resume elsewhere, or write defaults. */
export async function askSelectedAgent(
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
): Promise<AskAgentResult> {
  context.signal.throwIfAborted();
  if (!request.targetId) throw new Error('Target id is required for selected agent ask.');
  const target = await resolveSelectedTarget(request.targetId, request, context, options);
  if (target.agent !== request.agent)
    throw new Error('CLI target belongs to a different agent; nothing was sent.');
  if (target.kind === 'existing_session') {
    if (!target.sessionId)
      throw new Error('Selected session is unavailable; nothing was sent. Discover targets again.');
    return deliverExplicitSession({
      request,
      sessionId: target.sessionId,
      context,
      options,
      discoveredTarget: {
        title: target.title,
        cwd: target.cwd,
        ...(target.ideStore ? { ideStore: true } : {}),
      },
    });
  }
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
  const { run, sessionId, confirmed } = await runNewTaskTarget(
    target,
    linked,
    prompt,
    request,
    context,
    options,
    () => context.onAccepted?.(linked),
  );
  if (sessionId && (confirmed || run.status === 'completed')) {
    const recordTitle =
      request.subject?.trim() || request.message.trim().slice(0, 80) || target.title;
    recordSession(context.conversation, {
      agent: target.agent,
      sessionId,
      cwd: target.cwd,
      title: recordTitle,
      origin: 'new_task',
      createdAt: now,
      lastUsedAt: now,
    });
    context.persistConversation();
  }
  const selection = selectionNotice(target);
  return {
    agent: target.agent,
    status: run.status,
    finalText: run.finalText,
    subject,
    sessionTitle: target.title,
    live: false,
    ...(run.error ? { error: run.error } : {}),
    ...(run.mayStillBeWorking ? { mayStillBeWorking: true } : {}),
    notice: `${selection}${sessionId ? ` <${sessionId}>` : ''}.\n`,
  };
}
