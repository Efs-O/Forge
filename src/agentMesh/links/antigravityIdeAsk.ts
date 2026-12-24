/**
 * The `ask_agent` route that answers into an Antigravity conversation the owner
 * linked from the IDE — one opened with `forge.sh say antigravity`, so `origin`
 * is `first-inbound` or `user-set` and never `forge-created`.
 *
 * Such a chat keeps its trajectory in the IDE's own store under `~/.gemini/`,
 * not in the CLI's `antigravity-cli`, so a plain `agy --resume <id>` could only
 * answer `conversation "<id>" not found`. Pointing the CLI at the IDE store with
 * `--app_data_dir <name>` makes that same resume write one turn into the chat:
 * measured 2026-12-10 (P5) against a throwaway IDE chat, the other conversation
 * files in the store came back byte-identical, and after a window reload the IDE
 * showed the turn in place and answered a later message typed there from it. No
 * Antigravity extension command re-reads a chat, so the turn is invisible until
 * the owner reloads — which is what the notice has to say.
 *
 * The owner is still using this chat, so this route owns two rules the ladder in
 * `askAgentSessionRoutes.ts` must never apply to it: it never unlinks an IDE
 * link, whatever the run reports, and it keeps one writer per conversation,
 * because two turns written to one chat at the same moment collide in the store
 * (measured 2026-12-10: both used step 13, and writer B's reply contained writer
 * A's line).
 */
import { isAntigravityConversationNotFound } from '../../cliAgents/adapters/antigravityStreamProtocol';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import { describeError } from '../../util/describeError';
import { busPaths } from '../bus/agentBus';
import { exchangeLogPaths } from '../state/exchangeLog';
import { waitForAntigravityIdeIdle } from './antigravityIdeIdleCheck';
import { structuredAskResult, type AskAgentResult } from './askAgentResult';
import { get, touch, type AgentKind, type AgentLink } from './chatAgentLinks';
import { recordSession } from './chatAgentSessions';
import { claimHeadlessSession, releaseHeadlessSession } from './headlessSessionGuard';
import type { AskAgentRunResult } from './liveSessionDelivery';
import type { AskAgentRequest } from './askAgentRequest';
import type { AskAgentContext, AskAgentServiceOptions } from './askAgentService';

/** Shared by the text for a turn that landed and the text for one that ended
 *  early: either way the chat only shows it after a reload, and typing there
 *  before that can overwrite it. */
const RELOAD_NOTE =
  'Reload the Antigravity window to see it, and do not type in that chat until you have: ' +
  'a turn typed there now can overwrite this one.';

/** A resumed run that wrote somewhere other than the linked chat means the IDE
 *  chat shows nothing, so it is reported as a failure and the link is left
 *  exactly where it was — the same rule the ladder applies to a resume. */
const CHANGED_CONVERSATION_TEXT =
  'Antigravity resume returned a different conversation; nothing was written to the IDE chat and no link was changed.';

/** What the IDE route needs: the ask, its chat and the runtime that reaches the
 *  session; the link it writes into; and the prompt the ladder would have sent.
 *  `askAgentSessionRoutes.ts` builds the prompt and passes it in, because this
 *  file may not import anything back from there — the runtime cycle check in
 *  `scripts/check-cycles.mjs` would refuse the pair. */
interface AntigravityIdeAskArgs {
  request: AskAgentRequest;
  context: AskAgentContext;
  options: AskAgentServiceOptions;
  linked: AgentLink;
  /** The ask's heading, as every route names it in its own result. */
  title: string;
  prompt: string;
  markAccepted(target: AgentLink): void;
}

/** The link this file owns, or `undefined` for anything else: an Antigravity
 *  conversation the owner linked from the IDE. A `forge-created` link is a CLI
 *  conversation Forge started itself, and stays on the ladder with the other
 *  agents. Handing back the link rather than a yes/no keeps the caller's `linked`
 *  un-narrowed, so the ladder below the IDE branch still reads it normally. */
export function antigravityIdeLinkOf(
  agent: AgentKind,
  linked: AgentLink | undefined,
): AgentLink | undefined {
  if (agent !== 'antigravity' || !linked) return undefined;
  return linked.origin === 'forge-created' ? undefined : linked;
}

/** Ask one Antigravity IDE chat. The conversation is claimed before the first
 *  `await`, so two asks started in the same tick cannot both pass the guard, and
 *  it is released when the run settles, including when the run throws. */
export function runAntigravityIdeAsk(args: AntigravityIdeAskArgs): Promise<AskAgentResult> {
  const { sessionId } = args.linked;
  const busRoot = args.options.busRoot ?? busPaths().root;
  let claimed: boolean;
  try {
    claimed = claimHeadlessSession('antigravity', sessionId, { busRoot });
  } catch (error) {
    return Promise.resolve(
      ideAskFailure(
        args,
        `Could not claim Antigravity IDE session ${sessionId}: ${describeError(error)}`,
      ),
    );
  }
  if (!claimed)
    return Promise.resolve(
      ideAskFailure(
        args,
        `Antigravity IDE session ${sessionId} is already answering a Forge ask; try again when it finishes.`,
      ),
    );
  return performAntigravityIdeAsk(args).finally(() =>
    releaseHeadlessSession('antigravity', sessionId),
  );
}

/** One headless `agy` turn against the IDE's conversation store, then the
 *  bookkeeping the run earned: only a turn that actually landed touches the
 *  link, so a failed ask leaves the owner's link exactly as it was. */
async function performAntigravityIdeAsk(args: AntigravityIdeAskArgs): Promise<AskAgentResult> {
  const { request, context, options, linked, prompt } = args;
  const store =
    options.getConfig().agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE;
  const maxAgeMs =
    options.getConfig().agent_links?.headless_timeout_ms ??
    options.getLinkConfig().headless_timeout_ms;
  const idle = await waitForAntigravityIdeIdle({
    sessionId: linked.sessionId,
    storeName: store,
    logPath: exchangeLogPaths(options.busRoot ?? busPaths().root).log,
    maxAgeMs,
    signal: context.signal,
    ...(options.ideIdleDeps ? { deps: options.ideIdleDeps } : {}),
  });
  if (!idle.ok) return ideAskFailure(args, idle.error);
  let reportedDifferentId: string | undefined;
  const run = await options.runtime.runHeadless({
    agent: request.agent,
    link: linked,
    prompt,
    sessionTitle: linked.title,
    signal: context.signal,
    appDataDir: store,
    onAccepted: () => args.markAccepted(linked),
    // The run result carries no session id of its own (`toRunResult` in
    // `askAgentRuntime.ts`), so the id has to be captured as the CLI reports it.
    onSessionId: (reportedId) => {
      if (reportedId !== linked.sessionId) reportedDifferentId ??= reportedId;
    },
  });
  if (reportedDifferentId) return ideAskFailure(args, CHANGED_CONVERSATION_TEXT);
  if (run.status === 'completed') {
    const isCurrentLink = get(context.conversation, request.agent)?.sessionId === linked.sessionId;
    const touched = isCurrentLink ? touch(context.conversation, request.agent) : linked;
    recordSession(context.conversation, {
      agent: request.agent,
      sessionId: linked.sessionId,
      cwd: linked.cwd,
      title: linked.title,
      origin: linked.origin === 'first-inbound' ? 'inbound' : 'user_set',
      ideStore: true,
      createdAt: linked.linkedAt,
      lastUsedAt: touched.lastUsedAt,
    });
    context.persistConversation();
    if (isCurrentLink) context.onSessionLinked?.(touched);
    // The paragraph break belongs to the notice: `renderAskAgentResult` and
    // `renderAskReplyMessage` place a completed ask's notice immediately before
    // the reply with no separator of their own, and one newline is not a
    // paragraph break in Markdown.
    return ideAskResult(
      args,
      touched.title,
      run,
      `${writtenText(touched.title, linked.sessionId)}\n\n`,
    );
  }
  if (run.status === 'cancelled')
    // A cancelled ask's notice is joined straight to the status line by the same
    // renderer, so it carries its own break too.
    return ideAskResult(
      args,
      linked.title,
      run,
      `${endedEarlyText(linked.title, linked.sessionId)}\n\n`,
    );
  if (run.status === 'timed_out')
    // A timed-out ask goes down the failure path, where that renderer supplies
    // its own `\n\n` after the notice: ending this one with no break of its own
    // keeps the gap one break instead of two.
    return ideAskResult(args, linked.title, run, endedEarlyText(linked.title, linked.sessionId));
  // A conversation the store no longer has is the one failure the owner can act
  // on, so it gets words of its own. The CLI's detail is
  // `conversation "<id>" not found`, which names neither the store that was read
  // nor the link the owner may have to fix, and `isGoneMessage` in
  // `askAgentRuntime.ts` does not flag it, so this route re-matches the run's own
  // detail through the single owner of that pattern,
  // `isAntigravityConversationNotFound`. Nothing was written, so the link stays.
  if (isAntigravityConversationNotFound(run.error ?? ''))
    return ideAskFailure(args, notFoundText(linked.sessionId, store));
  return ideAskResult(args, linked.title, run);
}

/** The notice for a turn that landed in the chat. */
function writtenText(sessionTitle: string, sessionId: string): string {
  return `Written to Antigravity IDE chat "${sessionTitle}" <${sessionId}>. ${RELOAD_NOTE}`;
}

/** The notice for an ask that ended before the CLI answered: the half turn is
 *  already in the chat (measured 2026-12-10, P7 — SIGTERM with no output, and
 *  the next ask saw the half turn), so the same reload warning the success text
 *  carries applies here too. */
function endedEarlyText(sessionTitle: string, sessionId: string): string {
  return (
    'The ask ended before Antigravity answered, but a half turn may already be in ' +
    `IDE chat "${sessionTitle}" <${sessionId}>. ${RELOAD_NOTE}`
  );
}

/** The text for a conversation the store does not have. It has to name both
 *  causes the owner can act on — a chat deleted in the IDE, or a
 *  `antigravity_ide_store` that points at the wrong store — and say the link
 *  survived, which is what tells them they may fix the setting and ask again
 *  rather than having lost the link. */
function notFoundText(sessionId: string, store: string): string {
  return (
    `Antigravity IDE conversation ${sessionId} was not found in store "${store}": ` +
    'it was deleted in the IDE, or agent_bus.antigravity_ide_store names the wrong ' +
    'store. The link was not changed; fix the store setting, or unlink this session ' +
    'in the chat header and ask again to start a fresh one.'
  );
}

/** The IDE route's answer shape: `live: false`, because the `agy` process that
 *  wrote the turn is a one-shot run that has already exited, plus `ownerChat`,
 *  because the chat it wrote into is one the owner has. That pairing is the
 *  point: `live: true` would append the "edits this live session makes after its
 *  reply" note to a session that is gone, and `live: false` on its own would
 *  call it "a new background session, not one the owner has open", which is
 *  false of an IDE chat. */
function ideAskResult(
  args: AntigravityIdeAskArgs,
  sessionTitle: string,
  run: AskAgentRunResult,
  notice?: string,
): AskAgentResult {
  return {
    ...structuredAskResult(args.request.agent, args.title, sessionTitle, run, false, notice),
    ownerChat: true,
  };
}

/** A refusal this route decided for itself, before or after the run: the link is
 *  never changed, so nothing else has to happen around it. */
function ideAskFailure(args: AntigravityIdeAskArgs, error: string): AskAgentResult {
  return ideAskResult(args, args.linked.title, { status: 'failed', finalText: '', error });
}
