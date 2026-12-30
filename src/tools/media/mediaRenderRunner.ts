/** Starts a render by acquiring the GPU lease before unloading overlapping models, then launches the adapter in background; every exit releases the lease. */
import { acquireMediaGpuLease, type MediaGpuLeaseHandle } from '../../media/mediaGpuLease';
import { abortableSleep } from '../../util/abortableSleep';
import { getLogger } from '../../util/logger';
import { lookupProcessIdentity } from '../../backend/sdServerOwnerRecord';
import {
  backgroundExecutionManager,
  type BackgroundExecutionCompletion,
  type BackgroundExecutionManager,
  type BackgroundExecutionStart,
  type BackgroundExecutionStartOptions,
} from '../BackgroundExecutionManager';
import {
  freeGpusForEngine,
  type MediaGpuFreeingResult,
  type MediaModelLifecycle,
  type MediaOwnModelRef,
} from './mediaGpuFreeing';
import { warmWindowsJobKeeper } from '../../util/windowsJobKeeper';
import { runFinishedHookOnce, type MediaDeliveryReport } from './mediaRunDelivery';
import { archiveAnalysisManifest, mediaOutcomeNotice } from './mediaManifest';
import { BackgroundStartCancelledError } from '../backgroundExecutionTypes';

/** The text a turn cancelled before a render step gets; `step` names the step it did not reach. */
function cancelledBeforeStep(runId: string, step: string): string {
  return `media render for run ${runId} was cancelled before ${step}; nothing was started.`;
}

/** Starts a stage. A start the manager refused after an abort gets this turn's wording; every other failure passes through. */
async function startStage(
  background: BackgroundSeam,
  options: BackgroundExecutionStartOptions,
  runId: string,
): Promise<BackgroundExecutionStart> {
  try {
    return await background.start(options);
  } catch (error) {
    if (error instanceof BackgroundStartCancelledError) {
      throw new Error(cancelledBeforeStep(runId, 'the spawn'));
    }
    throw error;
  }
}

export interface MediaRenderRequest {
  runId: string;
  runDir: string;
  kind: 'video' | 'music';
  engineId: string;
  cudaDevices: readonly number[];
  /** `<configured python> <extension>/resources/media/media_job.py <job file>`. */
  command: string;
  args: readonly string[];
  cwd: string;
  jobFile: string;
  /** CUDA mask + run-local caches, set before Python starts (`media_job.require_cuda_environment`). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The chat to wake when this stage ends; its notice carries `summary`. */
  conversationId?: string;
  /**
   * The stage that must finish before this one can start — an audio analysis
   * whose text becomes the next stage's caption. Called after this stage's
   * child exits, while the lease is still held, so the two stages never
   * queue behind each other's GPU.
   */
  next?: () => Promise<MediaRenderRequest | undefined>;
  /**
   * The calling turn's abort. It stops the pre-spawn waits, never a running
   * render, and it stops a NEXT stage from being spawned: the stage already
   * running keeps its lease until its child is terminal.
   */
  abortSignal?: AbortSignal;
  /**
   * Runs once the final child is terminal, even if its exit notice was observed
   * early. What it reports about delivery is written into the run notes by
   * `runFinishedHookOnce`, so a notes write that fails cannot be read back as a
   * delivery that failed.
   */
  onFinished?: (
    completion: BackgroundExecutionCompletion,
  ) => Promise<MediaDeliveryReport | undefined>;
  /**
   * The free-VRAM check, run AFTER the overlapping models have been freed and
   * BEFORE the child is spawned, with what the free actually did. A guard that
   * runs before the free refuses a render that the free would have made room for,
   * and its refusal then tells the agent to go stop something the tool was about
   * to stop itself.
   */
  vramGuard?: (freed: MediaGpuFreeingResult) => Promise<void>;
  /**
   * The caller's own record of whether this request became a running child.
   * `spawnStage` sets it the instant `background.start` returns, and nothing else
   * writes it, so a caller whose setup threw can tell "nothing is running, this run
   * folder is mine to remove" from "a render child holds the GPU, the folder stays
   * for its manifest". Explicit hand-off: never inferred from the error.
   */
  handoff?: MediaRenderHandoff;
}

/**
 * The own model as the render runner sees it: its config identity, plus whether it
 * wants any of the cards a render asks for. `wantsCards` reads the config rather
 * than what is loaded, so it answers the same way whether or not that model is up
 * right now. It is the foreground switch: when it answers true, waiting for the
 * render inside the tool call is the only way to keep the chat's next step from
 * loading the model back onto the card the render is working on. A cloud model
 * names no cards, so it answers false.
 */
interface MediaRenderOwnModel extends MediaOwnModelRef {
  wantsCards(cards: readonly number[]): boolean;
}

/** The hand-off record: one boolean, written once, by `spawnStage` alone. */
export interface MediaRenderHandoff {
  handedOff: boolean;
}

export interface MediaRenderDeps {
  /** Loaded models, their busy state, and Forge's unload path. */
  lifecycle: MediaModelLifecycle;
  /**
   * The model this conversation is generating with, with the identity its config
   * entry carries (see `freeGpusForEngine`) and whether it wants a render's cards.
   * Absent means the call names no model, so the render runs in the background.
   */
  ownModel?: MediaRenderOwnModel;
  /**
   * Injectable: the real manager spawns; a unit test hands in a fake. Only
   * these two methods are used, so the seam stays a `Pick` rather than the
   * whole class.
   */
  background?: Pick<BackgroundExecutionManager, 'start' | 'waitFinished'>;
  acquireLease?: typeof acquireMediaGpuLease;
  /** Injectable lease location and process identity, so a test needs no Windows probe. */
  leasePath?: string;
  leasePid?: number;
  leaseProcessStartTime?: number;
  lookupProcessStartTime?: (pid: number) => Promise<number | undefined>;
  /** Injectable timers for the idle wait. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  idleWaitMs?: number;
  idlePollMs?: number;
  log?: (line: string) => void;
  /** Reports a staged run that ends before its final stage, since only the final stage emits the normal completion notice. */
  notifyChainFailure?: (event: {
    conversationId: string;
    runId: string;
    runDir: string;
    reason: string;
  }) => Promise<void>;
}

export interface MediaRenderStart {
  runId: string;
  executionId: string;
  pid: number | undefined;
  jobFile: string;
  unloaded: readonly string[];
  untouched: readonly { name: string; reason: string }[];
  /** The part of `unloaded` that was this conversation's own chat model. */
  unloadedOwnModel?: readonly string[];
  /**
   * Set only on a **foreground** render that completed while the tool call waited:
   * what a wake would have carried, and how long the render took. The tool prints
   * it as its own result instead of promising a wake.
   */
  finished?: { notice: string; elapsedMs: number };
  /**
   * A foreground render whose **turn** was cancelled while the tool was waiting.
   * The child is still rendering and still holds the GPU lease; the tool result
   * says so rather than pretending the render stopped.
   */
  cancelledWhileRendering?: boolean;
}

/** How long a freed card is given to hand its memory back before the VRAM guard reads it. */
const VRAM_SETTLE_MS = 500;

const defaultLog = (line: string): void => {
  getLogger().info(line);
};

async function defaultLookupProcessStartTime(pid: number): Promise<number | undefined> {
  return (await lookupProcessIdentity(pid))?.createdAt;
}

function releaseLease(lease: MediaGpuLeaseHandle, log: (line: string) => void): Promise<void> {
  return lease.release().then(
    () => undefined,
    (error: unknown) => {
      log(
        `[media] Could not release the media GPU lease: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          'Its staleness rule reclaims it once this pid is gone.',
      );
    },
  );
}

/**
 * Start one stage and re-attribute the lease to its child. The lease must name
 * the adapter, not this window: a force-killed extension host leaves the child
 * running with its VRAM, and a lease naming a dead pid would let a second
 * render start on top of it. A failed transfer is logged, never fatal — the
 * render has already started and the lease still names a live pid.
 */
type BackgroundSeam = Pick<BackgroundExecutionManager, 'start' | 'waitFinished'>;

async function spawnStage(
  req: MediaRenderRequest,
  lease: MediaGpuLeaseHandle,
  deps: MediaRenderDeps,
  background: BackgroundSeam,
  log: (line: string) => void,
  wake: boolean,
): Promise<MediaRenderStart> {
  // Only the stage that ends a run may wake the chat: an audio analysis stage
  // that woke it would tell the conversation "completed" before a single note
  // was rendered. `req.next` is what says another stage follows, so the wake
  // and its manifest summary ride on the final stage alone.
  const final = req.next === undefined;
  const handoff = req.handoff;
  // A render is long and stopable, so the job helper that makes a stop take the
  // whole command tree has to be up before the adapter exists.
  await warmWindowsJobKeeper();
  // The warm-up is an await before the spawn: a turn cancelled during it starts
  // nothing. The throw releases the lease in startMediaRender, like the
  // cancelled-before-the-free-VRAM-check path does.
  if (req.abortSignal?.aborted) {
    throw new Error(cancelledBeforeStep(req.runId, 'the spawn'));
  }
  const startOptions: BackgroundExecutionStartOptions = {
    command: req.command,
    args: [...req.args],
    cwd: req.cwd,
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.env ? { env: req.env } : {}),
    // The manager re-checks this after its own PATH refresh, the await that
    // sits between this stage and the spawn.
    ...(req.abortSignal ? { signal: req.abortSignal } : {}),
    ...(final && wake && req.conversationId ? { notifyConversationId: req.conversationId } : {}),
    // Read at exit, so the adapter's own final `manifest.json` write has
    // landed: a finished run reports its outputs, a run that died says it
    // ended without a manifest and hands over the tail of its log (the
    // ledger's manifest row). A non-final stage has no notice to carry, and
    // the manifest it does write is moved aside before the next stage starts.
    ...(final
      ? {
          exitSummary: async (completion: BackgroundExecutionCompletion) => {
            // The delivery report is part of what the chat is woken with, so the
            // finished file is queued — or its failure recorded in the run notes —
            // before the run folder is read for the notice.
            await runFinishedHookOnce(req, log, completion);
            return (await mediaOutcomeNotice(req.runDir)).lines.join('\n');
          },
        }
      : {}),
    // From the instant a child exists it owns this run folder. A caller catching a
    // setup failure has to leave that folder alone from then on, whatever the
    // error says, so the hand-off is recorded inside the spawn, not after `start`
    // returns: the manager can throw after the spawn (a refused job keeper, a
    // refused record), and its cleanup kill answers nothing, so a live child can
    // still be writing here when this call reports the failure.
    ...(handoff
      ? {
          onSpawned: () => {
            handoff.handedOff = true;
          },
        }
      : {}),
  };
  const started = await startStage(background, startOptions, req.runId);
  if (started.pid !== undefined) {
    try {
      const startTime = await (deps.lookupProcessStartTime ?? defaultLookupProcessStartTime)(
        started.pid,
      );
      if (startTime !== undefined) await lease.transfer(started.pid, startTime);
    } catch (error) {
      log(
        `[media] The GPU lease still names this window, not the render child: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    runId: req.runId,
    executionId: started.id,
    pid: started.pid,
    jobFile: req.jobFile,
    unloaded: [],
    untouched: [],
  };
}

/**
 * Say out loud, to the chat that was promised a wake, that the run is over and
 * why. The log line is written by the caller, which owns the technical wording;
 * this is the owner-facing half (BL-033). A failure to report is logged, never
 * thrown: the chain is already ending and the lease is going back either way.
 */
async function reportChainFailure(
  req: MediaRenderRequest,
  reason: string,
  deps: MediaRenderDeps,
  log: (line: string) => void,
): Promise<void> {
  if (!deps.notifyChainFailure || !req.conversationId) return;
  try {
    await deps.notifyChainFailure({
      conversationId: req.conversationId,
      runId: req.runId,
      runDir: req.runDir,
      reason,
    });
  } catch (error) {
    log(
      `[media] The failure of run ${req.runId} could not be reported to the chat: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function waitCurrentStage(
  current: MediaRenderStart,
  currentReq: MediaRenderRequest,
  deps: MediaRenderDeps,
  background: BackgroundSeam,
  log: (line: string) => void,
): Promise<boolean> {
  try {
    const completion = await background.waitFinished(current.executionId);
    if (currentReq.next) return true;
    // The backstop half of the one delivery: when the exit notice was silenced
    // or observed elsewhere, nothing else ran the caller's finished-file hook.
    await runFinishedHookOnce(currentReq, log, completion);
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(
      `[media] Could not wait for execution ${current.executionId}: ` +
        `${message}. The lease is released now rather than left to staleness.`,
    );
    await reportChainFailure(
      currentReq,
      `its running stage could not be waited on (${message}), so the render is over`,
      deps,
      log,
    );
    return false;
  }
}

async function resolveNextStageRequest(
  currentReq: MediaRenderRequest,
  deps: MediaRenderDeps,
  log: (line: string) => void,
): Promise<MediaRenderRequest | undefined> {
  let nextReq: MediaRenderRequest | undefined;
  try {
    nextReq = await currentReq.next?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`[media] The next stage of run ${currentReq.runId} was not started: ` + message);
    await reportChainFailure(
      currentReq,
      `it was not started (${message}), so nothing was rendered`,
      deps,
      log,
    );
    return undefined;
  }
  if (!nextReq) {
    await reportChainFailure(
      currentReq,
      'the next stage was not scheduled, so nothing more was rendered',
      deps,
      log,
    );
    return undefined;
  }
  // The stage that just ended wrote its own `manifest.json`. Rename it
  // aside as `analysis-manifest.json` (kept: it is the analysis record) so
  // the final notice can only read the render's own manifest, and a render
  // that died without one is reported as "ended without a manifest".
  if (!(await archiveAnalysisManifest(currentReq.runDir, log))) {
    await reportChainFailure(
      currentReq,
      'the finished stage’s manifest could not be moved aside, so the render stage was not started',
      deps,
      log,
    );
    return undefined;
  }
  return nextReq;
}

/** Waits for every stage before releasing the lease; turn cancellation silences notices but does not stop a background job or free its VRAM early. */
async function runStages(
  first: MediaRenderStart,
  firstReq: MediaRenderRequest,
  lease: MediaGpuLeaseHandle,
  deps: MediaRenderDeps,
  log: (line: string) => void,
  wake: boolean,
): Promise<void> {
  const background: BackgroundSeam = deps.background ?? backgroundExecutionManager;
  let current = first;
  let currentReq = firstReq;
  let stage = 1;
  try {
    for (;;) {
      const hasNext = await waitCurrentStage(current, currentReq, deps, background, log);
      if (!hasNext) break;
      if (firstReq.abortSignal?.aborted) {
        log(
          `[media] Run ${currentReq.runId} was stopped after stage ${stage}: the turn was ` +
            'cancelled, so no further stage was started. The lease is released now.',
        );
        break;
      }
      const nextReq = await resolveNextStageRequest(currentReq, deps, log);
      if (!nextReq) break;
      // The next stage loads a different model than the one that just ran — the
      // analysis stage loads Flamingo, the render stage loads the music engine's
      // checkpoint — so the free-VRAM check belongs here too, not only before the
      // first spawn. No re-free: this lease has been held since the first stage
      // freed the cards, so the freeing result handed over is the one stage 1
      // worked from, and the refusal says what that free did.
      if (nextReq.vramGuard) {
        try {
          await nextReq.vramGuard({ unloaded: first.unloaded, untouched: first.untouched });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(
            `[media] The next stage of run ${currentReq.runId} was refused by the free-VRAM ` +
              `check before it started: ${message}. The lease is released now.`,
          );
          await reportChainFailure(
            nextReq,
            `the free-VRAM check refused it before it started (${message}), so nothing more ` +
              'was rendered',
            deps,
            log,
          );
          break;
        }
      }
      try {
        current = await spawnStage(nextReq, lease, deps, background, log, wake);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(
          `[media] The next stage of run ${currentReq.runId} could not be started: ${message}. ` +
            'The lease is released now rather than left to staleness.',
        );
        await reportChainFailure(
          nextReq,
          `it could not be started (${message}), so nothing was rendered`,
          deps,
          log,
        );
        break;
      }
      currentReq = nextReq;
      stage += 1;
    }
  } finally {
    await releaseLease(lease, log);
  }
}

/**
 * Foreground or background. **True** when the model serving this conversation
 * wants one of the cards this render wants: a background render would be followed
 * by the chat's next step loading that model back onto the card the render is
 * working on — the failure this rule exists for (owner's decision, 2026-12-14).
 * **False** — the wake path, unchanged — for a render that only touched other
 * models, for a chat on a cloud model with no cards of its own, and for a call
 * that identifies no model at all.
 */
function renderRunsForeground(deps: MediaRenderDeps, req: MediaRenderRequest): boolean {
  return deps.ownModel?.wantsCards(req.cudaDevices) ?? false;
}

/**
 * Put the stage chain to work. **Background:** it runs detached, the caller gets
 * its start handle now, and the chat is woken when the final stage ends.
 * **Foreground:** the same chain is awaited inside the tool call, so nothing can
 * reload this chat's model onto the card the render is working on.
 */
async function handOffTheWatch(
  started: MediaRenderStart,
  req: MediaRenderRequest,
  lease: MediaGpuLeaseHandle,
  deps: MediaRenderDeps,
  log: (line: string) => void,
  foreground: boolean,
): Promise<MediaRenderStart> {
  const watch = runStages(started, req, lease, deps, log, !foreground);
  if (foreground) return await finishForeground(started, req, watch, log);
  watch.catch((error: unknown) =>
    log(
      `[media] Background lease watch failed for ${started.executionId}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  return started;
}

/**
 * Await the whole render inside the tool call, then hand back what a wake would
 * have said. This is the path a render takes when this conversation's own model
 * wanted one of the cards: the model is gone (or will be reloaded by the next
 * step), so a wake would only let the chat load it back onto the working card.
 *
 * Turn cancellation stops the **wait**, not the render: the child owns the card
 * until it ends, and the detached stage watch releases the lease then, so a
 * stopped turn never leaves the card free for a second render to start on top of
 * a running one. No wake is scheduled for a foreground run, cancelled or not —
 * the caller is sitting right here.
 */
async function finishForeground(
  started: MediaRenderStart,
  req: MediaRenderRequest,
  watch: Promise<void>,
  log: (line: string) => void,
): Promise<MediaRenderStart> {
  const beganAt = Date.now();
  const signal = req.abortSignal;
  const settling = watch.then(
    () => 'done' as const,
    (error: unknown) => {
      log(
        `[media] The foreground watch for run ${req.runId} failed: ` +
          `${error instanceof Error ? error.message : String(error)}. The lease is ` +
          'released by the stage chain; the notice below says what the run left behind.',
      );
      return 'failed' as const;
    },
  );
  if (signal) {
    // The wait and the cancellation race from the first moment: waiting for the
    // render to settle first would park a cancelled turn until the child ends,
    // which is the very thing the caller needs back.
    let onAbort: () => void = () => undefined;
    const stopping = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted');
      if (signal.aborted) resolve('aborted');
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const outcome = await Promise.race([settling, stopping]);
    signal.removeEventListener('abort', onAbort);
    if (outcome === 'aborted') {
      log(
        `[media] Run ${req.runId} is still rendering after the turn was cancelled. The GPU ` +
          'lease stays held until the child ends, and no wake follows a foreground run.',
      );
      started.cancelledWhileRendering = true;
      return started;
    }
  } else {
    await settling;
  }
  const { lines } = await mediaOutcomeNotice(req.runDir);
  started.finished = { notice: lines.join('\n'), elapsedMs: Date.now() - beganAt };
  return started;
}

/**
 * Start the render. Anything thrown after the lease is taken releases the lease
 * on its way out — a failed unload, an aborted turn before the spawn, or a
 * background manager that refuses the spawn — and the caller reports it to the
 * chat, per the ledger row "an unload that throws aborts the render before it
 * starts; the lease is released; the error goes to the chat".
 */
export async function startMediaRender(
  req: MediaRenderRequest,
  deps: MediaRenderDeps,
): Promise<MediaRenderStart> {
  const log = deps.log ?? defaultLog;
  const background = deps.background ?? backgroundExecutionManager;
  const acquire = deps.acquireLease ?? acquireMediaGpuLease;
  const owner = `media:${req.kind}:${req.engineId}`;
  const lease = await acquire(owner, req.cudaDevices[0], {
    ...(deps.leasePath ? { leasePath: deps.leasePath } : {}),
    ...(deps.leasePid ? { pid: deps.leasePid } : {}),
    ...(deps.leaseProcessStartTime ? { processStartTime: deps.leaseProcessStartTime } : {}),
    ...(deps.lookupProcessStartTime ? { lookupProcessStartTime: deps.lookupProcessStartTime } : {}),
  });
  try {
    const freed = await freeGpusForEngine(
      req.cudaDevices,
      {
        lifecycle: deps.lifecycle,
        ...(deps.ownModel ? { ownModel: deps.ownModel } : {}),
        ...(deps.wait ? { wait: deps.wait } : {}),
        ...(deps.idleWaitMs ? { idleWaitMs: deps.idleWaitMs } : {}),
        ...(deps.idlePollMs ? { idlePollMs: deps.idlePollMs } : {}),
        log,
      },
      req.abortSignal,
    );
    if (req.vramGuard) {
      if (freed.unloaded.length > 0) {
        // Let the freed memory land before the guard reads the card: an unload
        // answers when the engine confirms it, and the driver's reclaim comes a
        // moment later. Nothing was unloaded, nothing to wait for. `wait` is the
        // same injected timer the idle poll uses, so a unit test never sleeps.
        await (deps.wait ?? abortableSleep)(VRAM_SETTLE_MS, req.abortSignal);
        if (req.abortSignal?.aborted) {
          throw new Error(cancelledBeforeStep(req.runId, 'the free-VRAM check'));
        }
      }
      await req.vramGuard(freed);
    }
    // Foreground or background, decided once, here, before the first stage is
    // spawned: the spawn is what decides whether a wake gets scheduled at all.
    const foreground = renderRunsForeground(deps, req);
    const started = await spawnStage(req, lease, deps, background, log, !foreground);
    started.unloaded = freed.unloaded;
    started.untouched = freed.untouched;
    started.unloadedOwnModel = freed.unloadedOwnModel ?? [];
    return await handOffTheWatch(started, req, lease, deps, log, foreground);
  } catch (error) {
    await releaseLease(lease, log);
    throw error;
  }
}
