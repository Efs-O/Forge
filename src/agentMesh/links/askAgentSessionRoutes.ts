/**
 * The route an `ask_agent` call takes to reach one linked CLI session.
 *
 * Four routes, each tried only when the one before it could not answer: the
 * session that is already live here, the panel opened for this ask, a headless
 * resume of the linked session, and a session started here. A session that
 * turns out to be gone is unlinked, so the next ask does not fail the same way.
 *
 * Split out of `askAgentService.ts` (clone-ready plan function wave), which
 * keeps the concurrency counters and the tool-facing handler and calls
 * `askLinkedAgent` here.
 */
import { errorMessage } from '../../util/describeError';
import { MAX_SUBJECT_CHARS, type AskAgentRequest } from './askAgentRequest';
import {
  agentDisplayName,
  get,
  link,
  touch,
  unlink,
  type AgentKind,
  type AgentLink,
} from './chatAgentLinks';
import type { AskAgentResult } from './askAgentResult';
import { waitForLive, type AskAgentRunResult } from './liveSessionDelivery';
import type { ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import type { AskAgentContext, AskAgentServiceOptions } from './askAgentService';

function description(request: AskAgentRequest, title: string): string {
  const heading = request.subject?.trim() || request.message.trim().split(/\r?\n/u, 1)[0] || title;
  return heading.length > MAX_SUBJECT_CHARS ? `${heading.slice(0, MAX_SUBJECT_CHARS)}…` : heading;
}

/**
 * The header names the asking chat by title and id. Without the id, an agent
 * that wanted to message that chat again later (a follow-up, a correction) had
 * to go looking for it: `forge.sh who` prints titles, not ids, and one session
 * spent its turns finding the chat that had just asked it a question.
 */
function askHeader(request: AskAgentRequest, conversation: ConversationRuntime): string {
  const title = conversation.title.replace(/\s+/gu, ' ').trim();
  const shown = title.length > MAX_SUBJECT_CHARS ? `${title.slice(0, MAX_SUBJECT_CHARS)}…` : title;
  const followUp = `To message this chat again later: forge.sh say ${request.agent} --to ${conversation.id}`;
  return request.origin?.kind === 'owner'
    ? `[Owner message via Telegram, relayed by Forge chat "${shown}" · ${conversation.id}]\nThe owner wrote this, not Forge's model. Your answer goes back to the owner's Telegram chat.\n${followUp}`
    : `[Forge ask from chat "${shown}" · ${conversation.id}]\n${followUp}`;
}

function promptFor(
  request: AskAgentRequest,
  link: AgentLink,
  firstCodexAsk: boolean,
  conversation: ConversationRuntime,
): string {
  const task = request.message.trim();
  const subject = request.subject?.trim();
  const body = subject ? `Subject: ${subject}\n\n${task}` : task;
  const titleLine = firstCodexAsk ? `${link.title}\n\n` : '';
  const closing =
    request.origin?.kind === 'owner'
      ? 'Return your answer to the owner; Forge sends it to their Telegram chat.'
      : 'Return a concise answer for the Forge chat.';
  return `${titleLine}${askHeader(request, conversation)}\n\n${body}\n\n${closing}`;
}

/** The tool-facing answer: the run result, plus the notice that tells the
 *  asking chat what the route actually did. */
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

function createLink(
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  title: string,
  now: number,
): AgentLink {
  return {
    kind: agent,
    sessionId,
    cwd,
    title,
    linkedAt: now,
    lastUsedAt: now,
    origin: 'forge-created',
  };
}

/** What the owner can do when a resumed session also fails: the link is kept,
 *  so the same ask would fail the same way until the row is removed. */
const RESUME_FAILED_HINT =
  ' If it keeps failing, unlink this session in the chat header and ask again to start a fresh one.';

/**
 * The ask, its chat, and the runtime that reaches the session: the three every
 * step of the ladder works on, named once instead of threaded field by field.
 * `markAccepted` is the one-shot "the sender has the answer now" signal the
 * live transport, the headless resume and the fresh-session path all fire, and
 * it may fire only once per ask, so it belongs with the run, not with a step.
 */
type AskRun = {
  request: AskAgentRequest;
  context: AskAgentContext;
  options: AskAgentServiceOptions;
  markAccepted(target: AgentLink): void;
};

/** Where a step of the ladder left the ask: answered, or with the notice, the
 *  folder and the link a fresh session starts from. */
type AskStep =
  | { kind: 'answered'; result: AskAgentResult }
  | {
      kind: 'start-fresh';
      lead: string;
      sessionCwd: string;
      linked: AgentLink | undefined;
    };

/**
 * An Antigravity IDE conversation — one the owner linked with `forge.sh say
 * antigravity`, so `origin` is `first-inbound` or `user-set` and never
 * `forge-created` — keeps its trajectory in the IDE's own store, which the
 * `agy` CLI cannot read. Handing that session id to `agy --resume <id>` can
 * only answer `not_found: trajectory not found`, and the ladder below made
 * that worse rather than better: a liveness check, a headless resume, and —
 * worst — the unlink-and-start-a-new-session path that would have replaced
 * the link the owner is still using from the IDE. Refuse at the top instead,
 * so the IDE link survives untouched for `forge.sh say`, and only a fresh
 * chat (or an unlink in the chat header) gets an agy CLI session.
 */
function antigravityIdeLinkRefusal(
  agent: AgentKind,
  linked: AgentLink | undefined,
  title: string,
): AskAgentResult | undefined {
  if (agent !== 'antigravity' || !linked || linked.origin === 'forge-created') return undefined;
  return structuredAskResult(
    agent,
    title,
    linked.title,
    {
      status: 'failed',
      finalText: '',
      error:
        `This chat is linked to an Antigravity IDE session (${linked.sessionId}), ` +
        'which the agy CLI cannot resume. Unlink this session in the chat header ' +
        '(or open a fresh Forge chat) to start an agy CLI session here.',
    },
    false,
  );
}

/** Send to a session that is already live on this machine — the same call the
 *  panel path makes once the panel has come up. */
function sendToLiveSession(run: AskRun, linked: AgentLink): Promise<AskAgentRunResult> {
  const { request, context, options } = run;
  return options.runtime.sendLive(
    request.agent,
    linked,
    promptFor(request, linked, false, context.conversation),
    context.signal,
    'ask',
    () => run.markAccepted(linked),
    ...(request.origin ? [request.origin] : []),
  );
}

/**
 * Reach the linked session however it can be reached from here, and report
 * what the attempt actually did.
 *
 * A liveness check can fail outright instead of answering: reading a Codex
 * thread list means spawning a throwaway app-server, and that process not
 * answering in time is an error, not a "no" (`codexThreadIsLive`). Read as
 * "the session is gone", that used to hard-fail the ask with a discovery
 * message nobody could act on. Here it means "cannot be verified"; an
 * `every_ask` policy still tries the panel, then resumes headlessly if that
 * bounded check cannot confirm the session. The resume reports `sessionGone`
 * only when the CLI itself says the thread is gone.
 *
 * A link can also name a session this machine never had: `forge.sh say --new`
 * run from a desktop Claude session over WinRM writes the new chat's link
 * with the desktop's session id, so no transcript of it exists here. Such a
 * session is not live and never will be — neither the panel nor the headless
 * resume can reach it, so the ask unlinks and starts a fresh session.
 */
async function attemptLinkedTransport(
  run: AskRun,
  linked: AgentLink,
  step: { headlessOnly: boolean; panel: boolean; label: string },
): Promise<{
  liveResult?: AskAgentRunResult | undefined;
  lead: string;
  absent: boolean;
}> {
  const { context, options } = run;
  const agent = run.request.agent;
  let lead = '';
  let live = false;
  if (!step.headlessOnly) {
    try {
      live = await options.runtime.isLive(agent, linked);
    } catch (error) {
      lead = `${step.label} session could not be checked (${errorMessage(error)}); resumed headlessly. `;
    }
  }
  const absent = !live && options.runtime.hasLocalTranscript?.(agent, linked) === false;
  let liveResult: AskAgentRunResult | undefined;
  if (live) {
    if (step.panel) {
      const opened = await options.runtime.openPanel(agent, linked.sessionId);
      if (opened === 'unavailable')
        lead = `${step.label} panel could not be opened; using its live session. `;
    }
    liveResult = await sendToLiveSession(run, linked);
  } else if (step.panel && !absent) {
    const opened = await options.runtime.openPanel(agent, linked.sessionId);
    if (opened === 'opened') {
      // Opening a `vscode://` link is not a promise anyone can keep: the
      // opener reports `'opened'` whatever the panel then does, so the only
      // honest reading of a thread that never appears in the list is "it did
      // not come up". That used to be a dead end — the ask failed, the link
      // stayed `linked`, and every later send failed the same way. Now it
      // resumes the same session headlessly, exactly like the `'unavailable'`
      // case beside it, and a `sessionGone` from that resume takes the
      // existing unlink-and-start-a-new-session path.
      const cameUp = await waitForLive(
        options.runtime,
        agent,
        linked,
        options.getLinkConfig().panel_live_timeout_ms,
        context.signal,
      );
      if (cameUp === true) {
        lead = '';
        liveResult = await sendToLiveSession(run, linked);
      } else if (cameUp === 'unknown') {
        lead = `${step.label} session could not be checked; resumed headlessly. `;
      } else {
        lead = `${step.label} panel did not come up for session "${linked.title}"; resumed headlessly. `;
      }
    } else {
      lead = `${step.label} panel could not be opened; resumed headlessly. `;
    }
  }
  return { liveResult, lead, absent };
}

/** Drop a link that cannot be answered from here and say where its session
 *  went. Both the transport path and the resume path end here, each with the
 *  notice that names why. */
function unlinkGoneSession(
  run: AskRun,
  linked: AgentLink,
  notice: string,
): { sessionCwd: string; lead: string } {
  unlink(run.context.conversation, run.request.agent);
  run.context.persistConversation();
  return { sessionCwd: linked.cwd, lead: notice };
}

/**
 * Resume the linked session headlessly when the live transport did not answer.
 *
 * A thread another process still holds as its writer cannot be resumed, and
 * keeping the link would make every later ask fail the same way. It is
 * not gone, so the notice says where it is instead: usually a Codex panel
 * or another Codex window holding it open, not a run still working.
 */
async function resumeLinkedSession(
  run: AskRun,
  linked: AgentLink,
  step: { label: string; title: string; lead: string },
): Promise<AskStep> {
  const { context, options } = run;
  const agent = run.request.agent;
  const resumed = await options.runtime.runHeadless({
    agent,
    link: linked,
    prompt: promptFor(run.request, linked, false, context.conversation),
    sessionTitle: linked.title,
    signal: context.signal,
    onAccepted: () => run.markAccepted(linked),
    onSessionId: (sessionId) => {
      if (sessionId !== linked.sessionId)
        throw new Error(
          `${step.label} resume returned a different session id; no link was changed.`,
        );
    },
  });
  if (!resumed.sessionGone && !resumed.sessionLocked)
    return {
      kind: 'answered',
      result: structuredAskResult(
        agent,
        step.title,
        linked.title,
        resumed,
        false,
        resumed.status === 'completed'
          ? step.lead || undefined
          : step.lead
            ? `${step.lead.trimEnd()}${RESUME_FAILED_HINT}`
            : undefined,
      ),
    };
  const dropped = unlinkGoneSession(
    run,
    linked,
    resumed.sessionLocked
      ? `${step.label} session "${linked.title}" is open in another Codex window (for example the VS Code Codex panel) and could not be resumed; unlinked it and started a new one. `
      : `${step.label} session "${linked.title}" no longer exists; started a new one. `,
  );
  // The link stays visible to the fresh-session step: it was unlinked, not
  // erased, so the notice that step answers with still names the session that
  // was here.
  return {
    kind: 'start-fresh',
    lead: step.lead + dropped.lead,
    sessionCwd: dropped.sessionCwd,
    linked,
  };
}

/** Everything that can happen to a chat that already has a link: touch it, try
 *  the live transport (opening the panel when the policy says to), resume the
 *  session headlessly, and unlink it when it turns out to be gone. */
async function askLinkedSession(
  run: AskRun,
  step: {
    linked: AgentLink;
    headlessOnly: boolean;
    panel: boolean;
    label: string;
    title: string;
  },
): Promise<AskStep> {
  const { context } = run;
  const agent = run.request.agent;
  const linked = touch(context.conversation, agent);
  context.persistConversation();
  context.onSessionLinked?.(linked);
  const { liveResult, lead, absent } = await attemptLinkedTransport(run, linked, step);
  if (liveResult && !liveResult.sessionGone)
    return {
      kind: 'answered',
      result: structuredAskResult(
        agent,
        step.title,
        linked.title,
        liveResult,
        true,
        lead || undefined,
      ),
    };
  if (liveResult?.sessionGone || absent) {
    // A session this machine never had did not "no longer exist": the honest
    // notice says where it is, so the owner stops looking for a session that
    // was only ever running on the machine that opened the chat.
    const dropped = unlinkGoneSession(
      run,
      linked,
      absent
        ? `${step.label} session "${linked.title}" is not on this machine; started a new one. `
        : `${step.label} session "${linked.title}" no longer exists; started a new one. `,
    );
    return {
      kind: 'start-fresh',
      lead: lead + dropped.lead,
      sessionCwd: dropped.sessionCwd,
      linked: undefined,
    };
  }
  return resumeLinkedSession(run, linked, { label: step.label, title: step.title, lead });
}

/** True when a fresh session failed before it ever existed, so the link written
 *  for it must not survive: the same ask would fail the same way every time.
 *  Claude confirms its session id before it answers; Copilot says nothing at
 *  all until it has an answer, so an empty reply is the tell. */
function failedBeforeSessionExisted(
  agent: AgentKind,
  initial: AgentLink | undefined,
  result: AskAgentRunResult,
  sessionConfirmed: boolean,
): boolean {
  return (
    initial !== undefined &&
    result.status !== 'completed' &&
    (agent === 'claude'
      ? !sessionConfirmed
      : agent === 'copilot' && result.finalText.trim().length === 0)
  );
}

/** The ladder's last step: start a session this chat did not have, take the id
 *  the CLI reports as the link, and refuse an answer that never named one. */
async function startNewSessionAsk(
  run: AskRun,
  step: {
    label: string;
    title: string;
    sessionCwd: string;
    lead: string;
    createSessionId: () => string;
    linked: AgentLink | undefined;
  },
): Promise<AskAgentResult> {
  const { request, context, options } = run;
  const agent = request.agent;
  let linked = step.linked;
  const now = Date.now();
  const sessionId =
    agent === 'codex' || agent === 'antigravity' ? undefined : step.createSessionId();
  const initial = sessionId
    ? createLink(agent, sessionId, step.sessionCwd, `Forge · ${context.conversation.title}`, now)
    : undefined;
  if (initial) {
    linked = link(context.conversation, initial);
    context.persistConversation();
    context.onSessionLinked?.(linked);
  }
  const placeholder =
    initial ??
    createLink(
      agent,
      `pending-${agent}-session`,
      step.sessionCwd,
      `Forge · ${context.conversation.title}`,
      now,
    );
  let acceptedId = initial?.sessionId;
  let sessionConfirmed = false;
  const firstCodexAsk = agent === 'codex' && !initial;
  const prompt = promptFor(request, placeholder, firstCodexAsk, context.conversation);
  const result = await options.runtime.runHeadless({
    agent,
    link: placeholder,
    prompt,
    // Codex names its own thread, so there is no id to hand it here; `startNew`
    // says that explicitly so the runtime gives the driver nothing to resume.
    // The placeholder link is Forge's bookkeeping, not a thread Codex can find.
    ...(sessionId ? { createSessionId: sessionId } : { startNew: true }),
    sessionTitle: placeholder.title,
    signal: context.signal,
    onAccepted: () => run.markAccepted(linked ?? placeholder),
    onSessionId: (reportedId) => {
      if (initial) {
        if (reportedId !== initial.sessionId)
          throw new Error(
            `${step.label} created session ${reportedId}, expected ${initial.sessionId}.`,
          );
        sessionConfirmed = true;
      }
      if (!initial) {
        if (!reportedId.trim()) throw new Error(`${step.label} reported an empty session id.`);
        const saved = link(
          context.conversation,
          createLink(agent, reportedId, step.sessionCwd, placeholder.title, now),
        );
        acceptedId = saved.sessionId;
        linked = saved;
        context.persistConversation();
        context.onSessionLinked?.(saved);
      }
    },
  });
  if (failedBeforeSessionExisted(agent, initial, result, sessionConfirmed)) {
    unlink(context.conversation, agent);
    context.persistConversation();
  }
  if (result.status === 'completed' && !acceptedId)
    return structuredAskResult(
      agent,
      step.title,
      placeholder.title,
      {
        status: 'failed',
        finalText: '',
        error: `${step.label} returned without reporting a session id; its reply was not accepted.`,
      },
      false,
    );
  let lead = step.lead;
  if (firstCodexAsk && acceptedId) {
    const startedLine = `Codex: started a new background thread <${acceptedId}> (not your open Codex panel chat); use /link in this chat to link a panel chat instead.`;
    lead = [startedLine, lead.trim()].filter(Boolean).join('\n');
    lead += '\n';
  }
  return structuredAskResult(
    agent,
    step.title,
    linked?.title ?? placeholder.title,
    result,
    false,
    lead || undefined,
  );
}

/**
 * Ask one linked agent, through whichever route can actually reach it: the
 * live session, the panel opened for this ask, a headless resume of the linked
 * session, or a session started here. Each route falls to the next, and a
 * session that turns out to be gone is unlinked so the next ask does not fail
 * the same way.
 *
 * Split along those four routes (clone-ready plan function wave): the
 * Antigravity refusal, `askLinkedSession`, `resumeLinkedSession` and
 * `startNewSessionAsk` each own one route, and share the `AskRun` record —
 * the ask, its chat and the runtime — rather than a bag of the service's
 * collaborators.
 */
export async function askLinkedAgent(
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
  createSessionId: () => string,
): Promise<AskAgentResult> {
  const agent = request.agent;
  const label = agentDisplayName(agent);
  const title = description(request, context.conversation.title);
  const linked = get(context.conversation, agent);
  const refusal = antigravityIdeLinkRefusal(agent, linked, title);
  if (refusal) return refusal;
  // Forge-created exec threads have no panel reader; opening a panel would
  // also take their writer lock. Resume those headlessly, keeping panel-owned
  // user-set/first-inbound links on the live transport.
  const headlessOnly = agent === 'codex' && linked?.origin === 'forge-created';
  const panel =
    options.getLinkConfig().open_panel === 'every_ask' &&
    agent !== 'copilot' &&
    agent !== 'antigravity' &&
    !headlessOnly;
  let accepted = false;
  const markAccepted = (target: AgentLink): void => {
    if (accepted) return;
    accepted = true;
    context.onAccepted?.(target);
  };
  const run: AskRun = { request, context, options, markAccepted };
  let sessionCwd = linked?.cwd ?? context.workspaceRoot;
  let lead = '';
  // The link a fresh session inherits: gone (and so `undefined`) when the
  // transport found the session was not there, still visible when only the
  // resume gave up on it, and the untouched link when there was no ladder.
  let inherited: AgentLink | undefined = linked;
  if (linked) {
    const outcome = await askLinkedSession(run, { linked, headlessOnly, panel, label, title });
    if (outcome.kind === 'answered') return outcome.result;
    sessionCwd = outcome.sessionCwd;
    lead = outcome.lead;
    inherited = outcome.linked;
  }
  return startNewSessionAsk(run, {
    label,
    title,
    sessionCwd,
    lead,
    createSessionId,
    linked: inherited,
  });
}
