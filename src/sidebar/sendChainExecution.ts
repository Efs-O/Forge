/** Execute an admitted request, including turn logging, continuations, tell settlement, and wake.
 * Keep the single-turn guard and ensure user tells are never stranded.
 */

import type { AttachmentData } from './messageBridge';
import type { ConversationRuntime } from './conversation/sessionTypes';
import type { ModelConfig } from '../config/types';
import type { UserPromptOptions } from './transcriptMutations';
import type { SendPipelineDeps, SendRequestMetadata } from './SendPipeline';
import type { ChatAttachmentRef } from '../llm/types';
import type { SessionLogCoordinator } from './conversation/SessionLogCoordinator';
import type { RequestChainContext } from './RequestChainLifecycle';
import type { AdmissionDecision } from './ContextBudgetPublisher';
import {
  toRequestOutcome,
  type ForgeRequestOutcome,
  type ForgeTurnEndKind,
  type ForgeTurnOutcome,
} from './turn/turnOutcome';
import { isContextExhaustionReason } from '../agent/truncationRecovery';
import { backgroundExecutionManager } from '../tools/BackgroundExecutionManager';
import { chainStartOrigin, notifyConversationSettled } from '../chat/workerChatWake';
import {
  groupTellBatches,
  heldTellsOf,
  inputTextOf,
  runsAfterStop,
  sendNowOrder,
  type TellBatch,
} from './undeliveredTells';
import { getLogger } from '../util/logger';
import { logDetachedRejection } from '../util/detachedPromise';
import { errorMessage } from '../util/describeError';

const log = getLogger();

function turnEndDetails(turn: ForgeTurnOutcome | ForgeRequestOutcome): {
  outcome: ForgeTurnEndKind;
  finishReason?: string | null;
} {
  switch (turn.kind) {
    case 'completed':
      return {
        outcome: 'completed',
        ...('finishReason' in turn ? { finishReason: turn.finishReason } : {}),
      };
    case 'failed':
      return { outcome: 'failed' };
    case 'cancelled':
      return { outcome: 'cancelled' };
    case 'interrupted':
      return { outcome: 'interrupted' };
    default: {
      const exhaustive: never = turn;
      return exhaustive;
    }
  }
}

/** Everything admission hands to execution: the reservation and the prompt. */
export interface SendChainRequest {
  deps: SendPipelineDeps;
  /** The pipeline's own coordinator, so both halves write one session log. */
  sessionLogs: SessionLogCoordinator;
  conv: ConversationRuntime;
  chain: RequestChainContext;
  selectedModel: ModelConfig;
  text: string;
  attachments: AttachmentData[] | undefined;
  promptOptions: UserPromptOptions | undefined;
  metadata: SendRequestMetadata | undefined;
  attachmentRefs: ChatAttachmentRef[];
  initialPromptOptions: UserPromptOptions;
  /** The pipeline's own `send`, bound: a tell that survives the release becomes
   *  a new addressed request, which re-enters admission. */
  send: (
    text: string,
    attachments: AttachmentData[] | undefined,
    conversationId: string,
    promptOptions: UserPromptOptions | undefined,
    metadata: SendRequestMetadata | undefined,
  ) => Promise<ForgeRequestOutcome>;
}

interface NextTurnInputs {
  text: string;
  attachments: AttachmentData[] | undefined;
  options: UserPromptOptions | undefined;
}

type TurnStepResult =
  | { kind: 'done'; outcome: ForgeRequestOutcome }
  | { kind: 'next'; inputs: NextTurnInputs };

function stoppedBeforeTurn(
  deps: SendPipelineDeps,
  chain: RequestChainContext,
  convId: string,
  text: string,
  promptOptions: UserPromptOptions | undefined,
): ForgeRequestOutcome | undefined {
  const kind = deps.requestChains.terminationKind(chain);
  if (!kind) return undefined;
  if (!promptOptions?.internal && !promptOptions?.origin && !promptOptions?.sender)
    deps.post({ type: 'setInput', text, conversationId: convId });
  deps.post({ type: 'done', finishReason: 'cancelled', conversationId: convId });
  return { kind };
}

async function checkAdmissionAtEntry(
  deps: SendPipelineDeps,
  sessionLogs: SessionLogCoordinator,
  conv: ConversationRuntime,
  chain: RequestChainContext,
  text: string,
  promptOptions: UserPromptOptions | undefined,
): Promise<ForgeRequestOutcome | undefined> {
  if (promptOptions?.internal || !deps.evaluateAtAdmission) return undefined;
  let decision: AdmissionDecision = { kind: 'proceed' };
  try {
    decision = await deps.evaluateAtAdmission(conv);
  } catch (err) {
    // The threshold-aware path reports its own failures as `blocked`; a
    // throw here is a defect in the check, not evidence of an over-full window.
    log.warn(`[SendPipeline] admission check failed: ${errorMessage(err)}`);
  }
  if (decision.kind === 'blocked') {
    // The prompt never reached conv.messages; hand it back so it is not lost.
    deps.post({ type: 'error', message: decision.reason, conversationId: conv.id });
    if (!promptOptions?.origin && !promptOptions?.sender)
      deps.post({ type: 'setInput', text, conversationId: conv.id });
    deps.post({ type: 'done', finishReason: 'stop', conversationId: conv.id });
    sessionLogs.logTurnEnd(conv.id, 'blocked', 0);
    return { kind: 'failed', error: decision.reason };
  }
  if (!deps.requestChains.isCurrent(chain)) return { kind: 'cancelled' };
  return stoppedBeforeTurn(deps, chain, conv.id, text, promptOptions);
}

async function runSingleTurnInChain(
  deps: SendPipelineDeps,
  sessionLogs: SessionLogCoordinator,
  conv: ConversationRuntime,
  selectedModel: ModelConfig,
  inputs: NextTurnInputs,
): Promise<ForgeTurnOutcome> {
  let turn: ForgeTurnOutcome;
  const requestCountBeforeTurn = conv.model_request_count ?? 0;
  try {
    turn = await deps.agentLoop.runTurn(
      conv,
      selectedModel,
      inputs.text,
      inputs.attachments,
      inputs.options,
    );
  } finally {
    // The full save below writes this chat too, so its coalesced save is not needed.
    deps.agentLoop.coverTranscriptSave(conv.id);
    logDetachedRejection(deps.persistSession(), 'save chat state');
    deps.postSessionSync();
    sessionLogs.flushSessionLog(conv.id);
  }
  // After the flush, so the error lands beneath the rows it followed. A
  // failed turn writes no messages of its own, so without this the file
  // ends on the last successful tool row and reads as a healthy turn.
  if (turn.kind === 'failed') sessionLogs.logTurnError(conv.id, turn.error);
  if (turn.kind === 'cancelled' || turn.kind === 'interrupted') {
    sessionLogs.logTurnStopped(conv.id, turn.kind, turn.stopReason);
  }
  const end = turnEndDetails(turn);
  const rounds = Math.max(
    0,
    (conv.model_request_count ?? requestCountBeforeTurn) - requestCountBeforeTurn,
  );
  sessionLogs.logTurnEnd(conv.id, end.outcome, rounds, end.finishReason);
  return turn;
}

function consumeTurnTells(
  deps: SendPipelineDeps,
  convId: string,
  turn: ForgeTurnOutcome,
  pendingTellBatches: TellBatch[],
  setSendNowHeld: (held: boolean) => void,
): TurnStepResult | undefined {
  const undelivered = deps.midTurnInbox.takeUndelivered(convId);
  pendingTellBatches.push(...groupTellBatches(sendNowOrder(turn.kind, undelivered)));
  if (pendingTellBatches.length === 0) return undefined;
  if (turn.kind === 'cancelled' || turn.kind === 'interrupted') {
    setSendNowHeld(runsAfterStop(turn.kind, undelivered));
    return { kind: 'done', outcome: toRequestOutcome(turn) };
  }
  // `shift` answers `T | undefined` even though the guard above proved the
  // queue non-empty; checking keeps that proof in the type. A queue that
  // lied has nothing left to run, so the turn's own outcome ends the
  // request rather than a guessed batch.
  const nextBatch = pendingTellBatches.shift();
  if (nextBatch === undefined) return { kind: 'done', outcome: toRequestOutcome(turn) };
  const nextCreatedAt = nextBatch.createdAt ?? Date.now();
  if (!nextBatch.internal) {
    deps.post({
      type: 'userPrompt',
      text: nextBatch.text,
      createdAt: nextCreatedAt,
      conversationId: convId,
    });
  }
  deps.post({ type: 'generationStarted', conversationId: convId });
  return {
    kind: 'next',
    inputs: {
      text: nextBatch.text,
      attachments: undefined,
      options: {
        ...(nextBatch.ownerAuthored ? { ownerAuthored: true } : {}),
        ...(nextBatch.internal ? { internal: true } : {}),
        ...(nextBatch.origin ? { origin: nextBatch.origin } : {}),
        createdAt: nextCreatedAt,
      },
    },
  };
}

async function evaluateContinuation(
  deps: SendPipelineDeps,
  conv: ConversationRuntime,
  chain: RequestChainContext,
  turn: ForgeTurnOutcome,
): Promise<TurnStepResult> {
  // Context exhaustion is a failed provider turn, but it is also the one
  // failure auto-compaction can repair. Returning here used to bypass the
  // compaction policy entirely (most visible in background Telegram
  // conversations). Let that failure reach the addressed post-turn
  // policy; all other failures still retain their original outcome.
  const recoverableContextFailure = turn.kind === 'failed' && isContextExhaustionReason(turn.error);
  if (turn.kind !== 'completed' && !recoverableContextFailure) {
    return { kind: 'done', outcome: toRequestOutcome(turn) };
  }
  if (deps.requestChains.isContinuationSuppressed(chain)) {
    return { kind: 'done', outcome: toRequestOutcome(turn) };
  }
  deps.requestChains.setStage(chain, 'evaluating');
  const action = await deps.evaluateAfterTurn(conv, chain, turn);
  const terminationKind = deps.requestChains.terminationKind(chain);
  if (terminationKind) {
    const incompleteReason = turn.kind === 'completed' ? turn.incompleteReason : undefined;
    return {
      kind: 'done',
      outcome: {
        kind: terminationKind,
        ...(turn.finalText ? { finalText: turn.finalText } : {}),
        ...(incompleteReason ? { incompleteReason } : {}),
      },
    };
  }
  if (!action) return { kind: 'done', outcome: toRequestOutcome(turn) };

  deps.requestChains.setStage(chain, 'continuing');
  deps.post({ type: 'generationStarted', conversationId: conv.id });
  return {
    kind: 'next',
    inputs: { text: action.text, attachments: undefined, options: action.options },
  };
}

async function executeChainLoop(
  req: SendChainRequest,
  pendingTellBatches: TellBatch[],
  setSendNowHeld: (held: boolean) => void,
): Promise<ForgeRequestOutcome> {
  const { deps, sessionLogs, conv, chain, selectedModel, text, attachments, promptOptions } = req;
  const stopped = stoppedBeforeTurn(deps, chain, conv.id, text, promptOptions);
  if (stopped) return stopped;
  const blocked = await checkAdmissionAtEntry(deps, sessionLogs, conv, chain, text, promptOptions);
  if (blocked) return blocked;

  // Only the FIRST request of a chain carries the files the user sent; a
  // continuation re-sends neither the bytes nor their references.
  let inputs: NextTurnInputs = {
    text,
    attachments,
    options: req.attachmentRefs.length
      ? { ...req.initialPromptOptions, attachmentRefs: req.attachmentRefs }
      : req.initialPromptOptions,
  };
  for (;;) {
    const turn = await runSingleTurnInChain(deps, sessionLogs, conv, selectedModel, inputs);
    const tellStep = consumeTurnTells(deps, conv.id, turn, pendingTellBatches, setSendNowHeld);
    if (tellStep) {
      if (tellStep.kind === 'done') return tellStep.outcome;
      inputs = tellStep.inputs;
      continue;
    }
    const nextStep = await evaluateContinuation(deps, conv, chain, turn);
    if (nextStep.kind === 'done') return nextStep.outcome;
    inputs = nextStep.inputs;
  }
}

async function maybeNotifyOutcome(
  metadata: SendRequestMetadata | undefined,
  convId: string,
  outcome: ForgeRequestOutcome,
): Promise<void> {
  if (!metadata?.suppressWorkerWake) await notifyFinalOutcome(convId, outcome);
}

async function runFollowUpTellBatches(
  req: SendChainRequest,
  outcome: ForgeRequestOutcome,
  tellBatches: readonly TellBatch[],
): Promise<ForgeRequestOutcome> {
  const { conv, metadata, send } = req;
  let followUpOutcome: ForgeRequestOutcome = outcome;
  try {
    for (const batch of tellBatches) {
      followUpOutcome = await send(
        batch.text,
        undefined,
        conv.id,
        {
          ...(batch.ownerAuthored ? { ownerAuthored: true } : {}),
          ...(batch.internal ? { internal: true } : {}),
          ...(batch.origin ? { origin: batch.origin } : {}),
        },
        {
          suppressWorkerWake: true,
          ...(batch.internal ? {} : { echoPrompt: true }),
        },
      );
    }
  } catch (error) {
    await maybeNotifyOutcome(metadata, conv.id, {
      kind: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  await maybeNotifyOutcome(metadata, conv.id, followUpOutcome);
  return followUpOutcome;
}

async function settleAfterChainRelease(
  req: SendChainRequest,
  outcome: ForgeRequestOutcome,
  pendingTellBatches: TellBatch[],
  sendNowHeld: boolean,
): Promise<ForgeRequestOutcome> {
  const { deps, conv, metadata } = req;
  // A cancelled chain (Stop, forge.sh stop, a remote Stop) keeps its jobs
  // running and visible to `execution`; only their wake is cleared. An
  // interrupted chain is not disarmed: its steering turn still wants the notice.
  if (outcome.kind === 'cancelled') backgroundExecutionManager.disarmNotify(conv.id);
  const undeliveredAfterRelease = deps.midTurnInbox.takeUndelivered(conv.id);
  const tellBatches = [
    ...(sendNowHeld || outcome.kind === 'cancelled' || outcome.kind === 'interrupted'
      ? pendingTellBatches
      : []),
    ...groupTellBatches(undeliveredAfterRelease),
  ];
  if (tellBatches.length === 0) {
    await maybeNotifyOutcome(metadata, conv.id, outcome);
    return outcome;
  }
  const stopped = outcome.kind === 'cancelled' || outcome.kind === 'interrupted';
  if (stopped && !sendNowHeld && !runsAfterStop(outcome.kind, undeliveredAfterRelease)) {
    const userText = inputTextOf(tellBatches);
    if (userText) deps.post({ type: 'setInput', text: userText, conversationId: conv.id });
    for (const tell of heldTellsOf(tellBatches)) deps.midTurnInbox.add(conv.id, tell);
    await maybeNotifyOutcome(metadata, conv.id, outcome);
    return outcome;
  }
  // The chain has released here. A tell that arrived during evaluation or
  // compaction becomes a new addressed send, so it cannot be stranded in the
  // inbox after the original request has settled.
  return runFollowUpTellBatches(req, outcome, tellBatches);
}

export async function runSendChain(req: SendChainRequest): Promise<ForgeRequestOutcome> {
  const { deps, conv, chain, metadata } = req;
  // L2-a: the worker wake reads this mark when the chain settles, so only a
  // chain an origin-carrying message started wakes its opener. Suppressed
  // follow-up tell batches never notify on their own, and marking them would
  // hand the parent's settle notification the wrong chain's answer.
  // Known race: a chain admitted between chain A's reservation release and
  // A's settle notification overwrites A's mark, so A's settle can wake the
  // opener once with A's outcome, or not at all if B was owner-typed. The
  // worst case stays one missed or misattributed wake, never a double wake.
  if (!metadata?.suppressWorkerWake)
    chainStartOrigin.mark(conv.id, Boolean(req.promptOptions?.origin));
  let outcome: ForgeRequestOutcome;
  const pendingTellBatches: TellBatch[] = [];
  // Set when "Send now" interrupted the turn: its batches run after release.
  let sendNowHeld = false;
  try {
    outcome = await deps.requestChains.run(chain, () =>
      executeChainLoop(req, pendingTellBatches, (held) => {
        sendNowHeld = held;
      }),
    );
  } catch (error) {
    returnUndeliveredTells(deps, conv.id, pendingTellBatches);
    if (!metadata?.suppressWorkerWake) {
      await notifyFinalOutcome(conv.id, {
        kind: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
  return settleAfterChainRelease(req, outcome, pendingTellBatches, sendNowHeld);
}

export async function notifyFinalOutcome(
  conversationId: string,
  outcome: ForgeRequestOutcome,
): Promise<void> {
  await notifyConversationSettled(conversationId, outcome);
}

function returnUndeliveredTells(
  deps: SendPipelineDeps,
  conversationId: string,
  pending: readonly TellBatch[] = [],
): void {
  const undelivered = deps.midTurnInbox.takeUndelivered(conversationId);
  const batches = [...pending, ...groupTellBatches(undelivered)];
  const userText = inputTextOf(batches);
  if (userText) deps.post({ type: 'setInput', text: userText, conversationId });
  for (const tell of heldTellsOf(batches)) deps.midTurnInbox.add(conversationId, tell);
}
