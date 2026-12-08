/**
 * The cloud half of getting a turn to its endpoint (openrouter, openai): resolve
 * the token and call the API directly, with no local backend to wait for.
 *
 * Split out of `ProviderTurn.ts`, which keeps the local path and the shared
 * unwind (`finishTurn`) the two halves settle through; cloud and local differ
 * only at the front.
 */

import { resolveCloudRequestTarget } from '../../llm/CloudRequestResolver';
import { getLogger } from '../../util/logger';
import { describeError, errorMessage } from '../../util/describeError';
import { abortedTurnOutcome, type ForgeTurnOutcome } from './turnOutcome';
import { finishTurn, type ProviderTurnContext, type ProviderTurnRequest } from './ProviderTurn';
import { nextSuggestionEligible } from './nextSuggestionEligibility';
import {
  acquireExternalHold,
  isExternalCapacityRefusal,
  retryResumeAcquire,
  resumeWaitMessages,
  withSuspendedQuestionWait,
} from './providerQuestionWait';

const log = getLogger();

interface CloudTargetState {
  hold: { release(): void } | undefined;
  baseUrl: string;
  apiKey: string;
}

type CloudPrepareResult =
  | { ok: true; state: CloudTargetState }
  | { ok: false; outcome: ForgeTurnOutcome };

async function prepareCloudTarget(
  ctx: ProviderTurnContext,
  req: ProviderTurnRequest,
): Promise<CloudPrepareResult> {
  const { conv, model, text, attachments, promptOptions, ctrl, postC } = req;
  const convId = conv.id;
  let externalHold: { release(): void } | undefined;
  try {
    externalHold = await acquireExternalHold(
      ctx.pool,
      model.name,
      convId,
      conv.title,
      ctrl.signal,
      postC,
    );
    const { baseUrl, apiKey } = await resolveCloudRequestTarget(
      model,
      ctx.secrets,
      ctrl.signal,
      undefined,
      (m) => ctx.pool.prepareExternal?.(m.name),
    );
    if (ctrl.signal.aborted) throw new Error('Cloud model startup cancelled.');
    log.info(`[AgentLoop] ${model.provider} token resolved for model=${model.name}`);
    ctx.commitUserPrompt(conv, text, attachments, promptOptions);
    promptOptions?.onStarted?.();
    ctx.events.onBackendReady?.(model.name);
    postC({ type: 'ready' });
    return { ok: true, state: { hold: externalHold, baseUrl, apiKey } };
  } catch (err) {
    externalHold?.release();
    const msg = errorMessage(err);
    if (ctrl.signal.aborted) {
      postC({ type: 'done', finishReason: 'cancelled' });
      ctx.lifecycle.settle(convId);
      return { ok: false, outcome: abortedTurnOutcome(ctx.lifecycle.terminationKind(convId)) };
    }
    log.error(`[AgentLoop] ${model.provider} setup failed: ${msg}`);
    postC({ type: 'error', message: msg });
    // Setup can refuse a model switch while another chat holds the GPUs.
    // No prompt was committed yet; preserve it just as local startup does.
    if (!promptOptions?.internal && !promptOptions?.origin && !promptOptions?.sender)
      postC({ type: 'setInput', text });
    ctx.lifecycle.settle(convId);
    return { ok: false, outcome: { kind: 'failed', error: msg, finalText: '' } };
  }
}

async function runCloudQuestionWait<T>(
  ctx: ProviderTurnContext,
  state: CloudTargetState,
  conv: ProviderTurnRequest['conv'],
  model: ProviderTurnRequest['model'],
  ctrl: AbortController,
  postC: ProviderTurnRequest['postC'],
  wait: () => Promise<T>,
): Promise<T> {
  const convId = conv.id;
  return withSuspendedQuestionWait(
    ctx.lifecycle,
    convId,
    ctrl.signal,
    wait,
    async () => {
      state.hold?.release();
      state.hold = undefined;
    },
    async () => {
      const messages = resumeWaitMessages(convId, model.name, postC);
      state.hold = await retryResumeAcquire(
        ctrl.signal,
        async () => {
          let nextHold: { release(): void } | undefined;
          try {
            nextHold = await acquireExternalHold(
              ctx.pool,
              model.name,
              convId,
              conv.title,
              ctrl.signal,
              postC,
            );
            const target = await resolveCloudRequestTarget(
              model,
              ctx.secrets,
              ctrl.signal,
              undefined,
              (m) => ctx.pool.prepareExternal?.(m.name),
            );
            if (ctrl.signal.aborted) throw new Error('Cloud model reacquisition cancelled.');
            state.baseUrl = target.baseUrl;
            state.apiKey = target.apiKey;
            return nextHold;
          } catch (error) {
            nextHold?.release();
            throw error;
          }
        },
        isExternalCapacityRefusal,
        messages.waiting,
        messages.ready,
        (hold) => hold?.release(),
      );
      if (ctrl.signal.aborted) {
        state.hold?.release();
        state.hold = undefined;
        throw new Error('Cloud model reacquisition cancelled.');
      }
      ctx.events.onBackendReady?.(model.name);
    },
  );
}

function handleCloudTurnError(
  ctx: ProviderTurnContext,
  convId: string,
  model: ProviderTurnRequest['model'],
  ctrl: AbortController,
  postC: ProviderTurnRequest['postC'],
  err: unknown,
): ForgeTurnOutcome {
  if (ctrl.signal.aborted) {
    postC({ type: 'done', finishReason: 'cancelled' });
    return abortedTurnOutcome(ctx.lifecycle.terminationKind(convId));
  }
  // Use `describeError` to include the cause; undici collapses connection refusal, reset, and timeout into "fetch failed" at the top level.
  const rawMessage = describeError(err);
  const message =
    model.unload_path && isManagedServerInterruption(rawMessage)
      ? `the model server stopped or was unloaded during this turn (a crash, or another window loading a different model). ${rawMessage}`
      : rawMessage;
  log.error(`[AgentLoop] ${model.provider} agent loop error: ${message}`);
  postC({ type: 'error', message });
  return { kind: 'failed', error: message, finalText: '' };
}

/** Cloud providers (openrouter, openai): no local backend — resolve the token and
 *  call the API directly. */
export async function runCloudProviderTurn(
  ctx: ProviderTurnContext,
  req: ProviderTurnRequest,
): Promise<ForgeTurnOutcome> {
  const { conv, model, promptOptions, activeFile, ctrl, postC } = req;
  const convId = conv.id;
  const nextSuggestion = nextSuggestionEligible(
    ctx.getConfig?.().prompt_suggestions === true,
    model,
    convId,
    promptOptions,
  );
  const prepared = await prepareCloudTarget(ctx, req);
  if (!prepared.ok) return prepared.outcome;

  const state = prepared.state;
  const checkpoint = ctx.checkpoints.beginTurn(`turn-${Date.now()}`, convId);
  ctx.lifecycle.markStreaming(convId);
  ctx.events.onGenerationStarted?.(model.name, convId);
  let finalText = '';
  let outcome: ForgeTurnOutcome | undefined;
  try {
    const result = await ctx.runModelTurn({
      resolveBaseUrl: async () => state.baseUrl,
      conv,
      model,
      activeFile,
      ctrl,
      postC,
      apiKey: state.apiKey,
      checkpoint,
      withQuestionWait: <T>(wait: () => Promise<T>): Promise<T> =>
        runCloudQuestionWait(ctx, state, conv, model, ctrl, postC, wait),
      getApiKey: () => state.apiKey,
      nextSuggestion,
    });
    const incompleteReason = ctx.lifecycle.incompleteReason(convId);
    outcome = ctrl.signal.aborted
      ? abortedTurnOutcome(ctx.lifecycle.terminationKind(convId))
      : {
          kind: 'completed',
          finalText: result.finalText,
          finishReason: result.finishReason,
          ...(incompleteReason ? { incompleteReason } : {}),
        };
    finalText = result.finalText;
  } catch (err) {
    outcome = handleCloudTurnError(ctx, convId, model, ctrl, postC, err);
  } finally {
    try {
      // The turn's own error path threw before deciding, which is a failure.
      finishTurn(ctx, {
        conv,
        model,
        checkpoint,
        postC,
        releaseBackend: false,
        finalText,
        outcome: outcome?.kind ?? 'failed',
      });
    } finally {
      state.hold?.release();
    }
  }
  if (!outcome) throw new Error('Turn ended before an outcome was recorded.');
  return outcome;
}

function isManagedServerInterruption(message: string): boolean {
  return /I\/O operation on closed file|ECONNRESET|socket hang up|fetch failed|connection reset|stream.*closed/i.test(
    message,
  );
}
