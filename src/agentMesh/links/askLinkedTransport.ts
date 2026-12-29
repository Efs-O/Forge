/**
 * The transport half of the ask ladder: everything between "the chat has a
 * link" and "a fresh session must start" — the live send, the panel attempt,
 * the headless resume, and the unlink-and-replace that ends them. Split out
 * of `askAgentSessionRoutes.ts` when that file grew past the 450-line cap;
 * the prompt builders travel with it because the fresh-session route in the
 * original file imports `promptFor` and `withSessionIdNotice` back from here.
 */
import { errorMessage } from '../../util/describeError';
import { MAX_SUBJECT_CHARS, type AskAgentRequest } from './askAgentRequest';
import { touch, unlink, type AgentLink } from './chatAgentLinks';
import { structuredAskResult, type AskAgentResult } from './askAgentResult';
import { describeLinkedSessionLiveness, type LinkedSessionLiveness } from './linkedSessionLiveness';
import { forgetSession } from './chatAgentSessions';
import { waitForLive, type AskAgentRunResult } from './liveSessionDelivery';
import type { ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import type { AskAgentContext, AskAgentServiceOptions } from './askAgentService';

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
export type AskRun = {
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
  /** The liveness line for a session that is not live now: computed once here so
   *  the refusal and the resume lead report the same answer. */
  liveness?: LinkedSessionLiveness | undefined;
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
  // The line the refusal and the resume report for a session that is not live
  // now: only Claude has a store to check, and for every other agent the answer
  // is `unknown` and costs nothing.
  const liveness = live ? undefined : await describeLinkedSessionLiveness(agent, linked);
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
  return { liveResult, lead, absent, liveness };
}

function withSessionIdNotice(
  lead: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  const trimmed = lead?.trim() ?? '';
  if (!sessionId) return trimmed ? `${trimmed}\n` : undefined;
  if (trimmed.includes(sessionId)) return `${trimmed}\n`;
  return trimmed ? `${trimmed} Session <${sessionId}>.\n` : `Session <${sessionId}>.\n`;
}

/** Drop a link that cannot be answered from here and say where its session
 *  went. Both the transport path and the resume path end here, each with the
 *  notice that names why. */
function unlinkGoneSession(
  run: AskRun,
  linked: AgentLink,
  notice: string,
  forget = true,
): { sessionCwd: string; lead: string } {
  unlink(run.context.conversation, run.request.agent);
  if (forget) forgetSession(run.context.conversation, run.request.agent, linked.sessionId);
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
        withSessionIdNotice(
          resumed.status === 'completed'
            ? step.lead || undefined
            : step.lead
              ? `${step.lead.trimEnd()}${RESUME_FAILED_HINT}`
              : undefined,
          linked.sessionId,
        ),
      ),
    };
  const dropped = unlinkGoneSession(
    run,
    linked,
    resumed.sessionLocked
      ? `${step.label} session "${linked.title}" is open in another Codex window (for example the VS Code Codex panel) and could not be resumed; unlinked it and started a new one. `
      : `${step.label} session "${linked.title}" no longer exists; started a new one. `,
    Boolean(resumed.sessionGone),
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
export async function askLinkedSession(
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
  const { liveResult, lead, absent, liveness } = await attemptLinkedTransport(run, linked, step);
  if (liveResult && !liveResult.sessionGone)
    return {
      kind: 'answered',
      result: structuredAskResult(
        agent,
        step.title,
        linked.title,
        liveResult,
        true,
        withSessionIdNotice(lead || undefined, linked.sessionId),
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
        ? `${step.label} session "${linked.title}" is not on this machine; started a new one.${
            liveness?.state === 'missing' ? ` ${liveness.line}.` : ''
          } `
        : `${step.label} session "${linked.title}" no longer exists; started a new one. `,
      Boolean(liveResult?.sessionGone),
    );
    return {
      kind: 'start-fresh',
      lead: lead + dropped.lead,
      sessionCwd: dropped.sessionCwd,
      linked: undefined,
    };
  }
  // A stale session resumes headlessly, and the notice the chat reads names why:
  // the last write is stated, so no chat goes looking for it on disk.
  const staleLead =
    liveness?.state === 'stale'
      ? `${step.label} session "${linked.title}" is ${liveness.line}. `
      : '';
  return resumeLinkedSession(run, linked, {
    label: step.label,
    title: step.title,
    lead: `${staleLead}${lead}`,
  });
}

export { promptFor, withSessionIdNotice };
