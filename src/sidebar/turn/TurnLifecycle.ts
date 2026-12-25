/**
 * Per-conversation turn state: who is streaming, who is cancelling, and what
 * a cancel has to wait for.
 *
 * Split out of `AgentLoop`, which owns the turn itself. Every map here is keyed
 * by conversation id because tabs run independently — a cancel in one must not
 * block or abort another.
 */

import type { BackendController } from '../../backend/BackendController';
import { getLogger } from '../../util/logger';
import { describeError, errorMessage } from '../../util/describeError';
import type { ForgeTurnOutcome } from './turnOutcome';
import { logDetachedRejection } from '../../util/detachedPromise';

const log = getLogger();

export class TurnLifecycle {
  private readonly streamingConvIds = new Set<string>();
  private readonly modelDemandConvIds = new Set<string>();
  private readonly backgroundDemandConvIds = new Set<string>();
  private readonly questionSuspendedConvIds = new Set<string>();
  private readonly activeBackends = new Map<string, BackendController>();
  private readonly cancelControllers = new Map<string, AbortController>();
  private readonly settledMap = new Map<string, Promise<void>>();
  private readonly resolveSettledMap = new Map<string, () => void>();
  /** Turns that received cancellation and must finish unwinding before a new
   * request can acquire a backend. This includes worker delegation holds. */
  private readonly cancellingConvIds = new Set<string>();
  private readonly cancellationSettlements = new Set<Promise<void>>();
  private readonly terminationKinds = new Map<
    string,
    Extract<ForgeTurnOutcome['kind'], 'cancelled' | 'interrupted'>
  >();
  /** convId → why the last turn ended short. Set only when the turn was cut off
   *  rather than finished, so auto-compact can decide whether to resume it. */
  private readonly incompleteTurns = new Map<string, string>();

  get streaming(): boolean {
    return this.streamingConvIds.size > 0;
  }

  isStreaming(convId: string): boolean {
    return this.streamingConvIds.has(convId);
  }

  streamingIds(): ReadonlySet<string> {
    return this.streamingConvIds;
  }

  /** Conversations with live model work, excluding turns suspended on a question. */
  modelDemandIds(): ReadonlySet<string> {
    return this.modelDemandConvIds;
  }

  isCancellationPending(convId: string): boolean {
    return this.cancellingConvIds.has(convId);
  }

  /** Registers the turn's abort controller and the promise a cancel awaits. */
  register(convId: string, ctrl: AbortController): void {
    this.terminationKinds.delete(convId);
    this.cancelControllers.set(convId, ctrl);
    this.settledMap.set(
      convId,
      new Promise<void>((resolve) => this.resolveSettledMap.set(convId, resolve)),
    );
  }

  markStreaming(convId: string): void {
    this.streamingConvIds.add(convId);
    this.questionSuspendedConvIds.delete(convId);
    this.modelDemandConvIds.add(convId);
  }

  clearStreaming(convId: string): void {
    this.streamingConvIds.delete(convId);
    this.questionSuspendedConvIds.delete(convId);
    if (!this.backgroundDemandConvIds.has(convId)) this.modelDemandConvIds.delete(convId);
  }

  /** Drop scheduler/model demand without ending the live turn or send lock. */
  suspendModelDemand(convId: string): void {
    if (!this.streamingConvIds.has(convId)) return;
    this.questionSuspendedConvIds.add(convId);
    if (!this.backgroundDemandConvIds.has(convId)) this.modelDemandConvIds.delete(convId);
  }

  /** Restore demand after the provider has reacquired its original model. */
  resumeModelDemand(convId: string): void {
    if (!this.streamingConvIds.has(convId)) return;
    this.questionSuspendedConvIds.delete(convId);
    this.modelDemandConvIds.add(convId);
  }

  setBackend(convId: string, backend: BackendController): void {
    this.activeBackends.set(convId, backend);
  }

  clearBackend(convId: string): void {
    this.activeBackends.delete(convId);
  }

  /** Releases the turn: resolves whatever a cancel is waiting on and drops the
   *  controller, so the next request on this conversation starts clean. */
  settle(convId: string): void {
    this.resolveSettledMap.get(convId)?.();
    this.resolveSettledMap.delete(convId);
    this.settledMap.delete(convId);
    this.cancelControllers.delete(convId);
  }

  terminationKind(
    convId: string,
  ): Extract<ForgeTurnOutcome['kind'], 'cancelled' | 'interrupted'> | undefined {
    return this.terminationKinds.get(convId);
  }

  /** Marks a conversation busy for background work that is not a turn (the
   *  compaction summary). Without this that work streams while the UI and the
   *  send guards both read as idle. */
  beginBackgroundWork(convId: string): () => void {
    // Only the work that set the busy mark clears it: a release must not end a
    // live turn's mark, and must not leave the chat marked busy after the work
    // (a manual compaction did, so every later send read "still generating").
    const ownsStreaming = !this.streamingConvIds.has(convId);
    this.streamingConvIds.add(convId);
    this.backgroundDemandConvIds.add(convId);
    this.modelDemandConvIds.add(convId);
    return () => {
      if (ownsStreaming) this.streamingConvIds.delete(convId);
      this.backgroundDemandConvIds.delete(convId);
      if (!this.streamingConvIds.has(convId) || this.questionSuspendedConvIds.has(convId)) {
        this.modelDemandConvIds.delete(convId);
      }
    };
  }

  /** Why the last turn on this conversation stopped short, if it did. */
  incompleteReason(convId: string): string | undefined {
    return this.incompleteTurns.get(convId);
  }

  markIncomplete(convId: string, reason: string): void {
    this.incompleteTurns.set(convId, reason);
  }

  clearIncomplete(convId: string): void {
    this.incompleteTurns.delete(convId);
  }

  /** `stopBackend` defaults off: closing a tab (via `stopStreamingIfNeeded`)
   *  must not tear down a server other tabs — or other windows, under a shared
   *  runtime — are still using. Backend teardown belongs to BackendPool's
   *  release/eviction path, not to ending a turn. */
  async stopStreaming(
    convId?: string,
    stopBackend = false,
    reason = 'request stopped',
  ): Promise<void> {
    const cause = new Error(reason);
    cause.name = 'AbortError';
    const abort = (id: string, ctrl: AbortController): void => {
      if (ctrl.signal.aborted) return;
      // Capture the synchronous caller before unwinding loses its provenance.
      log.warn(`[TurnLifecycle] abort conversation=${id}: ${cause.stack ?? reason}`);
      ctrl.abort(cause);
    };
    if (convId) {
      const ctrl = this.cancelControllers.get(convId);
      if (!ctrl) return;
      abort(convId, ctrl);
      if (stopBackend) {
        try {
          await this.activeBackends.get(convId)?.stop();
        } catch (err) {
          // The abort stands; what is lost is the stop, so the served model may
          // still be resident and holding the port after the cancel.
          log.warn(`[TurnLifecycle] backend stop during abort failed: ${describeError(err)}`);
        }
      }
      await this.settledMap.get(convId);
      return;
    }
    for (const [id, ctrl] of this.cancelControllers) {
      abort(id, ctrl);
      if (stopBackend) {
        try {
          await this.activeBackends.get(id)?.stop();
        } catch (err) {
          log.debug(`[AgentLoop] backend stop during cancel-all failed: ${errorMessage(err)}`);
        }
      }
    }
    await Promise.all([...this.settledMap.values()]);
  }

  /** Stop the in-flight request without stopping the shared backend.
   * Aborting the request ends generation and releases its server slot.
   */
  cancel(convId?: string, reason?: string): Promise<void> {
    return this.beginCancellation(convId, false, 'cancelled', reason);
  }

  /** Abort only the active request and retain its loaded backend for steering. */
  interrupt(convId: string): Promise<void> {
    return this.beginCancellation(convId, false, 'interrupted');
  }

  private beginCancellation(
    convId: string | undefined,
    stopBackend: boolean,
    kind: 'cancelled' | 'interrupted',
    reason?: string,
  ): Promise<void> {
    const cancelling = convId
      ? this.cancelControllers.has(convId)
        ? [convId]
        : []
      : [...this.cancelControllers.keys()];
    if (cancelling.length === 0) return Promise.resolve();

    for (const id of cancelling) {
      this.cancellingConvIds.add(id);
      this.terminationKinds.set(id, kind);
    }
    const settled = this.stopStreaming(convId, stopBackend, reason)
      .catch((err) => {
        log.debug(`[AgentLoop] cancellation cleanup failed: ${errorMessage(err)}`);
      })
      .finally(() => {
        for (const id of cancelling) this.cancellingConvIds.delete(id);
      });
    this.cancellationSettlements.add(settled);
    logDetachedRejection(
      settled.finally(() => this.cancellationSettlements.delete(settled)),
      'sidebar: settle a cancelled turn',
    );
    return settled;
  }

  /** Wait for cancelled turns to release their backend/delegation resources.
   * Active, non-cancelled conversations remain independent and do not block. */
  async waitForCancelledTurns(): Promise<void> {
    while (this.cancellationSettlements.size > 0) {
      await Promise.all([...this.cancellationSettlements]);
    }
  }
}
