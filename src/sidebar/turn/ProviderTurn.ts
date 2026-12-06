/**
 * Getting a turn to a model endpoint: resolving a cloud target or starting a
 * local backend, then running the turn against the right base URL.
 *
 * Split out of `AgentLoop`, which keeps the routing decision. The two paths
 * differ only at the front — a cloud provider resolves a token, a local one
 * waits for `llama-server` — and share the checkpoint/lifecycle unwind.
 */

import type { ForgeConfig, ModelConfig } from '../../config/types';
import { nextSuggestionEligible } from './nextSuggestionEligibility';
import type { AttachmentData, HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { BackendTurnLease } from '../../backend/poolTypes';
import type { CheckpointStack, CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { IBackendPool } from '../../backend/BackendPool';
import type { TurnLifecycle } from './TurnLifecycle';
import type { SidebarProviderEvents } from '../AgentLoop';
import { getLogger } from '../../util/logger';
import type * as vscode from 'vscode';
import type { UserPromptOptions } from '../transcriptMutations';
import type { ToolCallingLoopResult } from '../../agent/ToolCallingLoop';
import type { ModelTurnRequest } from './ModelTurn';
import { abortedTurnOutcome, type ForgeTurnOutcome } from './turnOutcome';
import type { AgentProgressEvent } from './AgentProgress';
import { describeError } from '../../util/describeError';
import { checkpointReadyMessage } from '../checkpointStats';
import {
  isLocalCapacityRefusal,
  retryResumeAcquire,
  resumeWaitMessages,
  withSuspendedQuestionWait,
} from './providerQuestionWait';

const log = getLogger();

export interface ProviderTurnContext {
  getConfig?: () => ForgeConfig;
  pool: IBackendPool;
  lifecycle: TurnLifecycle;
  checkpoints: CheckpointStack;
  events: SidebarProviderEvents;
  secrets?: vscode.SecretStorage;
  /** Mirrors visible progress to remote surfaces (Telegram). */
  emitAgentProgress: (event: AgentProgressEvent) => void;
  commitUserPrompt: (
    conv: ConversationRuntime,
    text: string,
    attachments?: AttachmentData[],
    options?: UserPromptOptions,
  ) => void;
  /** Same request object as `TurnServices.runModelTurn`; see `ModelTurnRequest`. */
  runModelTurn: (request: ModelTurnRequest) => Promise<ToolCallingLoopResult>;
}

export interface ProviderTurnRequest {
  conv: ConversationRuntime;
  model: ModelConfig;
  text: string;
  attachments: AttachmentData[] | undefined;
  promptOptions?: UserPromptOptions;
  activeFile: string | undefined;
  ctrl: AbortController;
  postC: (msg: HostToWebview) => void;
}

/** The turn the shared unwind is settling: what to commit, what to tell the
 *  chat, and whether this path owns the backend it should clear. */
export interface FinishTurnOptions {
  conv: ConversationRuntime;
  model: ModelConfig;
  checkpoint: CheckpointSession;
  postC: (msg: HostToWebview) => void;
  releaseBackend: boolean;
  finalText: string;
  outcome: ForgeTurnOutcome['kind'];
}

/** Commit the checkpoint, settle the turn, and update the status bar in shared unwind.
 * Always settle in `finally`; checkpoint failure is a warning so a completed reply stays usable.
 */
export function finishTurn(ctx: ProviderTurnContext, options: FinishTurnOptions): void {
  const { conv, model, checkpoint, postC, releaseBackend, finalText, outcome } = options;
  const convId = conv.id;
  ctx.lifecycle.clearStreaming(convId);
  if (releaseBackend) ctx.lifecycle.clearBackend(convId);
  conv.updatedAt = Date.now();
  try {
    const depthBefore = ctx.checkpoints.depth(convId);
    ctx.checkpoints.commitTurn(checkpoint);
    if (ctx.checkpoints.depth(convId) > depthBefore)
      postC(checkpointReadyMessage(ctx.checkpoints, convId));
  } catch (err) {
    // What the user actually lost: `commit()` is what fires `onCommit`, so this
    // turn's file changes get no Keep/Undo entry at all.
    const message =
      `Forge: the reply finished, but it could not record this turn's file ` +
      `changes for Undo: ${describeError(err)}. Undo will not cover this turn; ` +
      'check the files with git diff.';
    log.error(
      `[AgentLoop] checkpoint commit failed model=${model.name} conv=${convId}: ${message}`,
    );
    // A webview post must not be what leaves the conversation unsettled.
    try {
      postC({ type: 'notice', severity: 'warning', message });
    } catch (err) {
      // What is lost is the notice itself: the chat never learns that Undo will
      // not cover this turn, although the log above already says so.
      log.warn(`[ProviderTurn] undo notice post failed: ${describeError(err)}`);
    }
  }
  try {
    ctx.events.onGenerationFinished?.(model.name, convId, finalText, outcome);
  } catch (err) {
    // The status-bar hook is also what clears `activeTurnModels`, so it runs
    // even after a failed commit; a throw here must not skip settle either.
    log.warn(`[AgentLoop] generation-finished hook failed model=${model.name}: ${String(err)}`);
  } finally {
    ctx.lifecycle.settle(convId);
  }
}

/** Delay backend status messages until `pool.acquire` has taken long enough to matter.
 * Warm-pool prompts stay quiet; cold startup still reports progress.
 */
const BACKEND_START_NOTICE_MS = 500;

/**
 * Headline for the remote progress message while the local backend is still
 * coming up. A remote reader cannot see the sidebar's `backendStarting` row, so
 * without this the message reads "Forge: working…" through a cold
 * `llama-server` spawn plus a multi-second model load — which looks like a
 * stalled turn rather than a startup.
 */
const BACKEND_START_PHASE = 'Forge: starting the local backend and loading the model…';

type LocalAcquireResult =
  | { ok: true; lease: BackendTurnLease }
  | { ok: false; outcome: ForgeTurnOutcome };

async function acquireInitialLease(
  ctx: ProviderTurnContext,
  model: ModelConfig,
  convId: string,
  ctrl: AbortController,
  postC: ProviderTurnRequest['postC'],
): Promise<{ lease: BackendTurnLease | undefined; error?: unknown }> {
  let turnLease: BackendTurnLease | undefined;
  let announcedStart = false;
  const notice = setTimeout(() => {
    announcedStart = true;
    postC({ type: 'backendStarting', message: 'Starting backend, please wait…' });
    ctx.emitAgentProgress({ conversationId: convId, kind: 'phase', text: BACKEND_START_PHASE });
  }, BACKEND_START_NOTICE_MS);
  try {
    if (typeof ctx.pool.acquireForTurn === 'function') {
      turnLease = await ctx.pool.acquireForTurn(model.name, { signal: ctrl.signal });
    } else {
      const legacyBackend = await ctx.pool.acquire(model.name);
      turnLease = { backend: legacyBackend, release: async () => undefined };
    }
    return { lease: turnLease };
  } catch (err) {
    return { lease: turnLease, error: err };
  } finally {
    // Cleared on the failure path too: a spawn that fails inside the window
    // reports its own error, and the notice would arrive after it.
    clearTimeout(notice);
    // Restore the default headline whichever way the wait ended, so the
    // startup phase never outlives the startup.
    if (announcedStart) {
      ctx.emitAgentProgress({ conversationId: convId, kind: 'phase', text: undefined });
    }
  }
}

async function prepareLocalBackend(
  ctx: ProviderTurnContext,
  req: ProviderTurnRequest,
): Promise<LocalAcquireResult> {
  const { conv, model, text, attachments, promptOptions, ctrl, postC } = req;
  const convId = conv.id;
  const initial = await acquireInitialLease(ctx, model, convId, ctrl, postC);
  const turnLease = initial.lease;
  if ('error' in initial || !turnLease) {
    await turnLease?.release();
    const msg = ctrl.signal.aborted
      ? 'Backend start cancelled.'
      : `Backend failed to start: ${describeError(initial.error)}`;
    ctx.events.onBackendError?.(msg);
    ctx.events.onTurnFailed?.(convId, msg);
    postC({ type: 'backendDown', message: msg });
    // The prompt never reached conv.messages, so the next sync drops its
    // optimistic row; hand it back, as an admission refusal does (U20-01).
    if (
      !ctrl.signal.aborted &&
      !promptOptions?.internal &&
      !promptOptions?.origin &&
      !promptOptions?.sender
    )
      postC({ type: 'setInput', text });
    if (ctrl.signal.aborted) postC({ type: 'done', finishReason: 'cancelled' });
    ctx.lifecycle.settle(convId);
    return {
      ok: false,
      outcome: ctrl.signal.aborted
        ? abortedTurnOutcome(ctx.lifecycle.terminationKind(convId))
        : { kind: 'failed', error: msg, finalText: '' },
    };
  }
  ctx.lifecycle.setBackend(convId, turnLease.backend);
  ctx.events.onBackendReady?.(model.name);
  if (ctrl.signal.aborted) {
    // Release BEFORE settling. Pressing Stop during a cold load used to leave
    // the turn pin at 1 for the life of the window.
    await turnLease.release();
    postC({ type: 'done', finishReason: 'cancelled' });
    ctx.lifecycle.settle(convId);
    return { ok: false, outcome: abortedTurnOutcome(ctx.lifecycle.terminationKind(convId)) };
  }
  ctx.commitUserPrompt(conv, text, attachments, promptOptions);
  promptOptions?.onStarted?.();
  postC({ type: 'ready' });
  return { ok: true, lease: turnLease };
}

async function runLocalQuestionWait<T>(
  ctx: ProviderTurnContext,
  leaseRef: { current: BackendTurnLease | undefined },
  convId: string,
  model: ModelConfig,
  ctrl: AbortController,
  postC: ProviderTurnRequest['postC'],
  wait: () => Promise<T>,
): Promise<T> {
  return withSuspendedQuestionWait(
    ctx.lifecycle,
    convId,
    ctrl.signal,
    wait,
    async () => {
      await leaseRef.current?.release();
      leaseRef.current = undefined;
    },
    async () => {
      const messages = resumeWaitMessages(convId, model.name, postC);
      const acquireForTurn = ctx.pool.acquireForTurn;
      if (!acquireForTurn) {
        throw new Error('Backend pool cannot safely reacquire the turn model.');
      }
      const reacquired = await retryResumeAcquire(
        ctrl.signal,
        async () => {
          const lease = await acquireForTurn(model.name, { signal: ctrl.signal });
          if (ctrl.signal.aborted) {
            await lease.release();
            throw new Error('Model reacquisition cancelled.');
          }
          return lease;
        },
        isLocalCapacityRefusal,
        messages.waiting,
        messages.ready,
        (lease) => lease.release(),
      );
      leaseRef.current = reacquired;
      if (ctrl.signal.aborted) {
        await reacquired.release();
        leaseRef.current = undefined;
        throw new Error('Model reacquisition cancelled.');
      }
      ctx.lifecycle.setBackend(convId, reacquired.backend);
      ctx.events.onBackendReady?.(model.name);
    },
  );
}

function handleLocalTurnError(
  ctx: ProviderTurnContext,
  convId: string,
  model: ModelConfig,
  ctrl: AbortController,
  postC: ProviderTurnRequest['postC'],
  err: unknown,
): ForgeTurnOutcome {
  if (ctrl.signal.aborted) {
    postC({ type: 'done', finishReason: 'cancelled' });
    return abortedTurnOutcome(ctx.lifecycle.terminationKind(convId));
  }
  const message = err instanceof Error ? err.message : String(err);
  // `provider` is optional and unset for local llama entries, which is how
  // this line read "[AgentLoop] undefined chat failed" in the 09-05 logs.
  log.error(`[AgentLoop] ${model.provider ?? 'local'} chat failed model=${model.name}: ${message}`);
  ctx.events.onBackendError?.(message);
  ctx.events.onTurnFailed?.(convId, message);
  postC({ type: 'error', message });
  return { kind: 'failed', error: message, finalText: '' };
}

/** Local providers: acquire (and if necessary start) the backend first. */
export async function runLocalProviderTurn(
  ctx: ProviderTurnContext,
  req: ProviderTurnRequest,
): Promise<ForgeTurnOutcome> {
  const { conv, model, activeFile, ctrl, postC, promptOptions } = req;
  const convId = conv.id;
  const nextSuggestion = nextSuggestionEligible(
    ctx.getConfig?.().prompt_suggestions === true,
    model,
    convId,
    promptOptions,
  );
  const acquired = await prepareLocalBackend(ctx, req);
  if (!acquired.ok) return acquired.outcome;

  const leaseRef: { current: BackendTurnLease | undefined } = { current: acquired.lease };
  const checkpoint = ctx.checkpoints.beginTurn(`turn-${Date.now()}`, convId);
  ctx.lifecycle.markStreaming(convId);
  ctx.events.onGenerationStarted?.(model.name, convId);
  let finalText = '';
  let outcome: ForgeTurnOutcome | undefined;
  try {
    const result = await ctx.runModelTurn({
      // The POOL, not `backend`. A model unloaded mid-turn comes back through
      // `startSlot`, which builds a new controller on a newly claimed port —
      // the one we hold is then orphaned and its baseUrl() is stale forever.
      resolveBaseUrl: async () => (await ctx.pool.acquire(model.name)).baseUrl(),
      conv,
      model,
      activeFile,
      ctrl,
      postC,
      apiKey: undefined,
      checkpoint,
      withQuestionWait: <T>(wait: () => Promise<T>): Promise<T> =>
        runLocalQuestionWait(ctx, leaseRef, convId, model, ctrl, postC, wait),
      getApiKey: undefined,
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
    outcome = handleLocalTurnError(ctx, convId, model, ctrl, postC, err);
  } finally {
    try {
      // The turn's own error path threw before deciding, which is a failure.
      finishTurn(ctx, {
        conv,
        model,
        checkpoint,
        postC,
        releaseBackend: true,
        finalText,
        outcome: outcome?.kind ?? 'failed',
      });
    } finally {
      await leaseRef.current?.release();
    }
  }
  if (!outcome) throw new Error('Turn ended before an outcome was recorded.');
  return outcome;
}
