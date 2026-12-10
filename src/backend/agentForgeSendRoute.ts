/** Admit Forge-directed messages, apply steer guards, and roll back every failed admission. */
import type * as http from 'http';
import { MAX_INBOUND_CHARS, forgeInboundPrompt } from '../agentMesh/bus/busContent';
import type { AgentInbox, InboxMessageOptions } from '../agentMesh/bus/agentInbox';
import {
  ADMISSION_WAIT_MS,
  createAdmissionReceiptWaiter,
  type AgentAdmissionReceipt,
} from '../agentMesh/bridge/agentAdmissionReceipt';
import type { AgentSender } from '../agentMesh/links/chatAgentLinks';
import {
  AgentRouteHttpError as HttpError,
  requireText,
  type AgentRouteFields,
} from './agentRouteFields';
import { parseAgentMessageOptions, parseFromConversation } from './agentMessageOptions';
import { admitInboundMessage, type InboundAdmissionDeps } from './agentInboundAdmission';
import { noticesForSender, sendJsonWithWaitingVerdicts } from './agentWaitingVerdicts';
import type { AgentRoutesDeps } from './agentRoutesDeps';

/** The members this route reads itself: the inbox it accepts into, the steer
 *  guard and interrupt that back a `priority=steer` send, the pending-reply
 *  record every failed admission rolls back, the peer-writer note, the live-delivery
 *  check behind the inbound prompt, the model list `forgeMessageOptions` refuses
 *  an unknown `model` against, the admission-wait bound, and the waiting answers
 *  appended to the response. */
type ForgeSendOwnDeps = Pick<
  AgentRoutesDeps,
  | 'admissionWaitMs'
  | 'configuredModels'
  | 'inbox'
  | 'interruptForge'
  | 'pendingReplies'
  | 'recordPeerWriter'
  | 'senderIsLive'
  | 'steerGuard'
  | 'waitingVerdicts'
>;

/** What `sendForgeInboundMessage` takes: its own reads plus everything
 *  `admitInboundMessage` reads, because this module hands that call its whole
 *  `deps` object. Nothing here reaches past these. */
export type ForgeSendRouteDeps = ForgeSendOwnDeps & InboundAdmissionDeps;

async function guardSteerBeforeQueue(
  target: Awaited<ReturnType<typeof admitInboundMessage>>['target'],
  pendingReplyId: string | undefined,
  expectedEpoch: number | undefined,
  deps: ForgeSendRouteDeps,
): Promise<void> {
  if (target === undefined || deps.steerGuard === undefined) {
    throw new HttpError(
      409,
      'this window cannot say which chat a steer would reach. Nothing was queued.',
    );
  }
  const refusal = await deps.steerGuard(target.conversationId, target.title, expectedEpoch);
  if (refusal) {
    if (pendingReplyId) deps.pendingReplies?.remove(pendingReplyId);
    throw new HttpError(409, `${refusal}. Nothing was queued.`);
  }
}

async function handleHeldSteerDispatch(params: {
  res: http.ServerResponse;
  from: string;
  id: string;
  queued: number;
  target: Awaited<ReturnType<typeof admitInboundMessage>>['target'];
  pendingReplyId: string | undefined;
  expectedEpoch: number | undefined;
  declaredSender: AgentSender | undefined;
  deps: ForgeSendRouteDeps;
}): Promise<void> {
  const { res, from, id, queued, target, pendingReplyId, expectedEpoch, declaredSender, deps } =
    params;
  let outcome: Awaited<ReturnType<NonNullable<typeof deps.interruptForge>>>;
  try {
    // The backstop carries the epoch the sender read: a chain that moved
    // between the guard and here is caught while the held message has
    // still never run, so taking it back is a guaranteed withdrawal.
    outcome = (await deps.interruptForge?.(from, target?.conversationId, expectedEpoch)) ?? {
      steered: false as const,
      reason: 'no Forge turn was stopped',
    };
  } catch (error) {
    deps.inbox.cancel(from, id);
    if (pendingReplyId) deps.pendingReplies?.remove(pendingReplyId);
    throw error;
  }
  // Nothing was interrupted, so this message does not belong in the
  // inbox either: it would land in front of a turn the owner has not
  // answered. The queue never started it, so taking it back is certain.
  if (!outcome.steered && outcome.blocked) {
    deps.inbox.cancel(from, id);
    if (pendingReplyId) deps.pendingReplies?.remove(pendingReplyId);
    throw new HttpError(409, `${outcome.reason}. Nothing was queued.`);
  }
  // The last guard has passed: the held message may now start, in the
  // lane the interrupted turn is freeing.
  const released = deps.inbox.release(id);
  // `release` runs one dispatch pass before it returns, so the queue's answer
  // immediately after it is this window's own proof: a steer the pass took has
  // begun running, and one still waiting will be read at its chat's next round.
  // Reported even when nothing was stopped — `steered:false` with the chat busy
  // means the message queued behind that turn, and the sender must not promise
  // the turn that only the queue can give it.
  const turnStarted = released && !deps.inbox.isQueued(id);
  return sendJsonWithWaitingVerdicts(
    res,
    202,
    { queued, id, ...outcome, turnStarted },
    noticesForSender(deps.waitingVerdicts, declaredSender?.sessionId),
  );
}

function acceptForgeInboxMessage(params: {
  from: string;
  text: string;
  steerForge: boolean;
  messageOptions: InboxMessageOptions;
  target: Awaited<ReturnType<typeof admitInboundMessage>>['target'];
  pendingReplyId: string | undefined;
  deps: ForgeSendRouteDeps;
}): NonNullable<ReturnType<AgentInbox['accept']>> {
  const { from, text, steerForge, messageOptions, target, pendingReplyId, deps } = params;
  let accepted: ReturnType<AgentInbox['accept']>;
  try {
    accepted = deps.inbox.accept(
      forgeInboundPrompt(
        from,
        text,
        messageOptions.sender,
        // Only a sender whose session this window can reach live is promised
        // an automatic answer; the rest are pointed at `read-verdict`.
        messageOptions.sender ? (deps.senderIsLive?.(messageOptions.sender) ?? true) : true,
      ),
      from,
      steerForge,
      steerForge ? { ...messageOptions, hold: true } : messageOptions,
    );
  } catch (error) {
    if (pendingReplyId) deps.pendingReplies?.remove(pendingReplyId);
    throw error;
  }
  if (accepted === undefined) {
    if (pendingReplyId) deps.pendingReplies?.remove(pendingReplyId);
    // A `--new` opened its chat before the inbox was asked, so the refusal
    // has to name what it left behind: an empty chat nobody told the owner
    // about is a tab they cannot find, and a retry opens a second one.
    throw new HttpError(
      429,
      `Forge has too many unread agent messages${
        target
          ? `. The new chat "${target.title}" (${target.conversationId}) is open and empty; close it, or clear the inbox and send again`
          : ''
      }.`,
    );
  }
  return accepted;
}

async function respondToAcceptedInboundMessage(params: {
  res: http.ServerResponse;
  queued: number;
  id: string;
  target: Awaited<ReturnType<typeof admitInboundMessage>>['target'];
  pendingReplyId: string | undefined;
  queuedBehindRunningTurn: boolean;
  receipt: ReturnType<typeof createAdmissionReceiptWaiter> | undefined;
  messageOptions: InboxMessageOptions;
  declaredSender: AgentSender | undefined;
  deps: ForgeSendRouteDeps;
}): Promise<void> {
  const {
    res,
    queued,
    id,
    target,
    pendingReplyId,
    queuedBehindRunningTurn,
    receipt,
    messageOptions,
    declaredSender,
    deps,
  } = params;
  // The bounded wait, for a sender that asked: this window answers as soon as it
  // can prove anything about the turn (started, claimed by a running turn, or
  // refused on its way up), and says `pending` rather than guessing once the
  // bound passes. The `202` and the inbox id are the same answer either way, so
  // an older sender reads exactly what it always did; and nothing here waits
  // past the bound, resends, or promises that a late failure will be reported.
  // A sender that goes away mid-wait stops the waiting but never the accepted
  // work: `close` only answers the question this response was going to ask.
  let admissionReceipt: AgentAdmissionReceipt | undefined;
  if (receipt) {
    const stopWaiting = (): void => receipt.close();
    res.once('close', stopWaiting);
    admissionReceipt = await receipt.waitFor(deps.admissionWaitMs ?? ADMISSION_WAIT_MS);
    res.removeListener('close', stopWaiting);
    // The answer is out, so the callback this window attached is dead weight:
    // the message may sit in that queue or run for many minutes, and it must not
    // hold this request's closure (or its socket) alive for any of that. The
    // accepted work itself is untouched.
    messageOptions.onAdmission = undefined;
  }
  // The sender may have given up while this window was waiting. Writing to a
  // response whose socket is gone answers nothing, so skip it.
  if (admissionReceipt && (res.writableEnded || res.destroyed)) return;
  return sendJsonWithWaitingVerdicts(
    res,
    202,
    {
      queued,
      id,
      ...(target ? { conversationId: target.conversationId, title: target.title } : {}),
      ...(pendingReplyId ? { exchangeId: pendingReplyId } : {}),
      ...(admissionReceipt ? { admission: admissionReceipt } : {}),
      ...(pendingReplyId && target
        ? {
            receipt: `Forge received your message (chat "${target.title}")${queuedBehindRunningTurn ? ' — queued behind the running turn' : ''}`,
          }
        : {}),
    },
    noticesForSender(deps.waitingVerdicts, declaredSender?.sessionId),
  );
}

function parseSteerRequest(
  fields: AgentRouteFields,
  deps: ForgeSendRouteDeps,
): { steerForge: boolean; expectedEpoch: number | undefined } {
  const steerForge =
    (typeof fields['priority'] === 'string' ? fields['priority'] : '').trim().toLowerCase() ===
    'steer';
  // A window that cannot interrupt cannot steer. Said here, before anything
  // is queued, because the answer it would otherwise give is the one a plain
  // send gives — "queued" — and the sender would report an interruption that
  // nothing here was ever going to make.
  if (steerForge && !deps.interruptForge)
    throw new HttpError(409, 'this window cannot steer a Forge chat. Nothing was queued.');
  const steerEpochField =
    typeof fields['steer_epoch'] === 'string' ? fields['steer_epoch'].trim() : '';
  if (steerForge && steerEpochField !== '' && !Number.isInteger(Number(steerEpochField)))
    throw new HttpError(400, 'steer_epoch must be an integer when it is sent');
  return {
    steerForge,
    expectedEpoch: steerForge && steerEpochField !== '' ? Number(steerEpochField) : undefined,
  };
}

/**
 * Deliver one inbound message to a Forge chat. `from` and `sender` arrive
 * already validated by the router, which is also where a thrown
 * `AgentRouteHttpError` becomes the response the sender reads.
 */
export async function sendForgeInboundMessage(
  res: http.ServerResponse,
  input: {
    fields: AgentRouteFields;
    from: string;
    sender?: AgentSender;
    deps: ForgeSendRouteDeps;
  },
): Promise<void> {
  const { fields, from, sender: declaredSender, deps } = input;
  const text = requireText(fields, MAX_INBOUND_CHARS);
  const { steerForge, expectedEpoch } = parseSteerRequest(fields, deps);
  const fromConversation = parseFromConversation(fields);
  const admission = await admitInboundMessage({
    from,
    ...(declaredSender ? { sender: declaredSender } : {}),
    messageOptions: forgeMessageOptions(fields, deps),
    deps,
  });
  const options = admission.messageOptions;
  const target = admission.target;
  const pendingReplyId = admission.pendingReplyId;
  const queuedBehindRunningTurn = admission.queuedBehindRunningTurn ?? false;
  // Refuse an unguarded or stale steer before queueing; the final epoch check runs
  // after admission while the item remains unstarted, preventing interruption of newer work.
  if (steerForge) {
    await guardSteerBeforeQueue(target, pendingReplyId, expectedEpoch, deps);
  }
  // Startup evidence is asked for by a peer window, and only by one that says so:
  // a declared CLI sender keeps the immediate acceptance its callers are written
  // against, and a request that names no peer chat cannot be waited for on
  // anybody's behalf. A steer is never waited on either — it answers whether a
  // turn was stopped, which is a different question than whether one started.
  const waitForAdmission =
    options.waitForAdmission === true &&
    declaredSender === undefined &&
    fromConversation !== undefined &&
    !steerForge;
  const receipt = waitForAdmission ? createAdmissionReceiptWaiter() : undefined;
  const messageOptions: InboxMessageOptions = {
    ...options,
    ...(receipt ? { onAdmission: receipt.settle } : {}),
  };
  const { position: queued, id } = acceptForgeInboxMessage({
    from,
    text,
    steerForge,
    messageOptions,
    target,
    pendingReplyId,
    deps,
  });
  if (fromConversation && target) {
    deps.recordPeerWriter?.(target.conversationId, { id: fromConversation, title: from });
  }
  if (steerForge) {
    return handleHeldSteerDispatch({
      res,
      from,
      id,
      queued,
      target,
      pendingReplyId,
      expectedEpoch,
      declaredSender,
      deps,
    });
  }
  return respondToAcceptedInboundMessage({
    res,
    queued,
    id,
    target,
    pendingReplyId,
    queuedBehindRunningTurn,
    receipt,
    messageOptions,
    declaredSender,
    deps,
  });
}

/** The inbound message options, with `model` refused unless this window has it. */
function forgeMessageOptions(
  fields: AgentRouteFields,
  deps: Pick<AgentRoutesDeps, 'configuredModels'>,
): InboxMessageOptions {
  const parsed = parseAgentMessageOptions(fields);
  const validModels = [...(deps.configuredModels?.() ?? [])];
  if (parsed.model && !validModels.includes(parsed.model)) {
    throw new HttpError(
      400,
      `model: unknown model "${parsed.model}"; valid models: ${validModels.join(', ') || '(none configured)'}`,
    );
  }
  return parsed;
}
