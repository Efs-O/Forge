/**
 * The ledger row CI-enforces (docs/plans/MEDIA_SHIPPED_PLAN.md, "State x
 * lifecycle ledger": "the lease is released on every exit path"): a fake
 * background process that (a) exits 0, (b) exits non-zero, (c) throws before
 * the spawn, and (d) is aborted must each leave no lease file. Added here: the
 * child-error path, the idle-wait timeout, the lease transfer to the child pid,
 * and a two-stage run whose lease is released once, after the LAST stage.
 *
 * The lease is the real protocol in a temp folder; only the process is faked,
 * so no ComfyUI, GPU job or network call runs.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaGpuFreeingResult } from '../../src/tools/media/mediaGpuFreeing';
import { acquireMediaGpuLease, type MediaGpuLeaseRecord } from '../../src/media/mediaGpuLease';
import type {
  BackgroundExecutionCompletion,
  BackgroundExecutionManager,
  BackgroundExecutionStartOptions,
  BackgroundExecutionStatus,
} from '../../src/tools/BackgroundExecutionManager';
import { mediaOutcomeNotice } from '../../src/tools/media/mediaManifest';
import { BackgroundStartCancelledError } from '../../src/tools/backgroundExecutionTypes';
import {
  deliveryReportLine,
  noConversationDeliveryReason,
} from '../../src/tools/media/mediaRunDelivery';
import {
  startMediaRender,
  type MediaRenderDeps,
  type MediaRenderRequest,
} from '../../src/tools/media/mediaRenderRunner';

/**
 * `appendRunNotes` is the one seam this file mocks: the "notes write that fails"
 * test makes it reject at once with an EPERM-shaped error instead of letting the
 * real `writeFileAtomic` retry a doomed write for its whole 2.5 s budget —
 * measured at 3,164 ms for that test alone, which tipped it over the 5 s cap in a
 * loaded full-CI run. The default implementation delegates to the real function,
 * so every other test runs unchanged; `afterEach` restores the default after the
 * failing test replaces it.
 */
const appendRunNotesMock = vi.hoisted(() => ({
  fn: vi.fn<(runDir: string, lines: readonly string[]) => Promise<void>>(),
  real: undefined as ((runDir: string, lines: readonly string[]) => Promise<void>) | undefined,
}));

vi.mock('../../src/tools/media/mediaRun', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/tools/media/mediaRun')>();
  appendRunNotesMock.real = actual.appendRunNotes;
  appendRunNotesMock.fn.mockImplementation(actual.appendRunNotes);
  return { ...actual, appendRunNotes: appendRunNotesMock.fn };
});

/** Test hook: `onWarm` runs inside the job-keeper warm-up, the pre-spawn await. */
const warm = vi.hoisted(() => ({ onWarm: undefined as (() => void) | undefined }));

vi.mock('../../src/util/windowsJobKeeper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/windowsJobKeeper')>();
  return {
    ...actual,
    warmWindowsJobKeeper: async () => {
      warm.onWarm?.();
      return actual.warmWindowsJobKeeper();
    },
  };
});

void (null as unknown as BackgroundExecutionManager);

let root: string;
let leasePath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-runner-'));
  leasePath = path.join(root, 'media-gpu', 'lease.json');
});
afterEach(async () => {
  appendRunNotesMock.fn.mockReset();
  appendRunNotesMock.fn.mockImplementation(appendRunNotesMock.real!);
  await fs.rm(root, { recursive: true, force: true });
});

async function leaseExists(): Promise<boolean> {
  try {
    await fs.access(leasePath);
    return true;
  } catch {
    return false;
  }
}

/** Wait for the detached chain to hand the lease back. Generous: the whole
 *  suite runs this file under load, and the release is a promise chain, not a
 *  timer, so only the machine's scheduling can make it slow.
 *
 *  real fs: a deadline poll over the real lease file, bounded at 1 s. */
async function leaseReleased(): Promise<boolean> {
  try {
    await vi.waitFor(async () => expect(await leaseExists()).toBe(false), { timeout: 1_000 });
    return true;
  } catch {
    return false;
  }
}

/** Wait until the chain has started this many stages (deadline poll, 1 s). */
async function startedStages(manager: FakeManager, count: number): Promise<boolean> {
  try {
    await vi.waitFor(() => expect(manager.starts.length).toBeGreaterThanOrEqual(count), {
      timeout: 1_000,
    });
    return true;
  } catch {
    return false;
  }
}

interface FakeManager {
  /** Every option set the runner handed `background.start`, notice fields included. */
  starts: BackgroundExecutionStartOptions[];
  waitFinished: (id: string, signal?: AbortSignal) => Promise<unknown>;
  resolve: (completion?: unknown) => void;
}

function fakeManager(delayed = true): FakeManager {
  const manager: FakeManager = {
    starts: [],
    resolve: () => undefined,
    waitFinished: () => Promise.resolve({ status: 'completed', exitCode: 0 }),
  };
  const gates: ((completion: unknown) => void)[] = [];
  const earlyCompletions: unknown[] = [];
  manager.waitFinished = (id, signal) => {
    void id;
    void signal;
    if (earlyCompletions.length) return Promise.resolve(earlyCompletions.shift());
    const gate = new Promise<unknown>((resolve) => {
      gates.push((completion) => resolve(completion));
    });
    return delayed ? gate : Promise.resolve(undefined);
  };
  manager.resolve = (completion) => {
    const result = completion ?? { status: 'completed', exitCode: 0 };
    const gate = gates.shift();
    if (gate) gate(result);
    else earlyCompletions.push(result);
  };
  // The runner's own options are what the notice tests read: a non-final stage
  // must carry neither `notifyConversationId` nor `exitSummary`, so the analysis
  // stage of a two-stage run cannot wake the chat before anything rendered.
  const view = {
    start: (spec: BackgroundExecutionStartOptions) => {
      manager.starts.push(spec);
      const pid = 4240 + manager.starts.length;
      // The real manager calls this the instant its child exists, before anything
      // else in `start` can throw, so the fake follows the same contract.
      spec.onSpawned?.(pid);
      return {
        id: `exec-${manager.starts.length}`,
        status: 'running' as BackgroundExecutionStatus,
        pid,
        startedAt: Date.now(),
      };
    },
    waitFinished: (id: string, signal?: AbortSignal) => manager.waitFinished(id, signal),
  };
  (manager as { view?: unknown }).view = view;
  return manager;
}

function request(overrides: Partial<MediaRenderRequest> = {}): MediaRenderRequest {
  return {
    runId: 'm-run-1',
    runDir: root,
    kind: 'video',
    engineId: 'ltx25',
    cudaDevices: [2],
    command: 'python',
    args: ['media_job.py', 'job.json'],
    cwd: root,
    jobFile: path.join(root, 'job.json'),
    env: { CUDA_VISIBLE_DEVICES: '2' },
    timeoutMs: 60_000,
    conversationId: 'conversation-1',
    ...overrides,
  };
}

function depsFor(manager: FakeManager, overrides: Partial<MediaRenderDeps> = {}): MediaRenderDeps {
  return {
    lifecycle: {
      loadedModels: () => [{ name: 'strata', gpus: [0, 1] }],
      isBusy: () => false,
      unloadModel: async () => ({ unloaded: true }),
    },
    leasePath,
    leasePid: 10,
    leaseProcessStartTime: 1000,
    lookupProcessStartTime: async (pid) => (pid === 10 ? 1000 : 2000),
    background: (manager as { view?: unknown }).view as MediaRenderDeps['background'],
    log: () => {},
    ...overrides,
  };
}

/** A chat model the fake lifecycle does not list, so the free never touches it. */
function ownModelWanting(wants: boolean): NonNullable<MediaRenderDeps['ownModel']> {
  return { name: 'own-model', wantsCards: () => wants };
}

async function readLease(): Promise<MediaGpuLeaseRecord> {
  return JSON.parse(await fs.readFile(leasePath, 'utf8')) as MediaGpuLeaseRecord;
}

/** Wait until the lease record names this pid, on a clock rather than a count of
 *  tries, and read only every 50 ms: the re-attribution is a write + flush + rename
 *  over a file this test is watching, and on Windows a reader can make that rename
 *  wait. Measured on the GitHub windows runner and on a local full-suite run, both
 *  of which saw the record still naming stage 1's child long after a 50 ms sleep and
 *  once after 8 s of polling, while the same test lands the transfer in a few ms when
 *  the machine is quiet — so the wait is long and the assertions are unchanged.
 *
 *  real fs: a deadline poll over the lease file this test watches, bounded by the
 *  timeout argument. */
async function leaseNames(pid: number, timeoutMs = 25_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await readLease()).pid === pid) return true;
    } catch {
      // The record is between writes.
    }
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('startMediaRender: the lease is released on every exit path', () => {
  it('releases the lease when the child exits 0, and names the child while it runs', async () => {
    const manager = fakeManager();
    const started = await startMediaRender(request(), depsFor(manager));
    expect(started.executionId).toBe('exec-1');
    // The lease is still held while the render is, and it names the child pid
    // rather than this window, so a force-killed host cannot orphan the GPU.
    expect(await leaseExists()).toBe(true);
    expect((await readLease()).pid).toBe(4241);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('releases the lease when the child exits non-zero', async () => {
    const manager = fakeManager();
    manager.waitFinished = () => Promise.resolve({ status: 'failed', exitCode: 3 });
    await startMediaRender(request(), depsFor(manager));
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('releases the lease when the spawn itself throws, and reports the failure', async () => {
    const manager = fakeManager(false);
    const deps = depsFor(manager);
    const throwing: MediaRenderDeps = {
      ...deps,
      background: {
        start: () => {
          throw new Error('background execution limit reached');
        },
        waitFinished: () =>
          Promise.resolve({
            id: 'exec-0',
            status: 'completed',
            exitCode: 0,
            error: undefined,
            pid: undefined,
            startedAt: 0,
            finishedAt: 0,
          }),
      },
    };
    await expect(startMediaRender(request(), throwing)).rejects.toThrow(
      /background execution limit reached/,
    );
    expect(await leaseExists()).toBe(false);
  });

  it('releases the lease when the turn is aborted before the spawn', async () => {
    const controller = new AbortController();
    controller.abort();
    const deps = depsFor(fakeManager(false), {
      lifecycle: {
        loadedModels: () => [{ name: 'worker', gpus: [2] }],
        isBusy: () => true,
        unloadModel: async () => ({ unloaded: true }),
      },
      wait: () => Promise.resolve(),
      idleWaitMs: 10,
      idlePollMs: 5,
    });
    await expect(
      startMediaRender({ ...request(), abortSignal: controller.signal }, deps),
    ).rejects.toThrow(/aborted/);
    expect(await leaseExists()).toBe(false);
  });

  it('does not spawn when the turn is aborted during the job-keeper warm-up', async () => {
    const manager = fakeManager();
    const controller = new AbortController();
    warm.onWarm = () => controller.abort();
    try {
      await expect(
        startMediaRender({ ...request(), abortSignal: controller.signal }, depsFor(manager)),
      ).rejects.toThrow(/cancelled before the spawn/);
    } finally {
      warm.onWarm = undefined;
    }
    expect(manager.starts).toHaveLength(0);
    expect(await leaseExists()).toBe(false);
  });

  it('names the spawn when the manager refuses a start aborted in its PATH refresh', async () => {
    const manager = fakeManager();
    const controller = new AbortController();
    // The manager's own post-refresh check: it sees the abort and refuses before
    // any child exists, so the runner must map its error to the media wording.
    const background: MediaRenderDeps['background'] = {
      start: async () => {
        controller.abort();
        throw new BackgroundStartCancelledError();
      },
      waitFinished: async () => {
        throw new Error('no child was started, so nothing waits on one');
      },
    };
    await expect(
      startMediaRender(
        { ...request(), abortSignal: controller.signal },
        depsFor(manager, { background }),
      ),
    ).rejects.toThrow(
      'media render for run m-run-1 was cancelled before the spawn; nothing was started.',
    );
    expect(manager.starts).toHaveLength(0);
    expect(await leaseExists()).toBe(false);
  });

  it('releases the lease when the child never started (its error path)', async () => {
    const manager = fakeManager();
    manager.waitFinished = () => Promise.resolve({ status: 'failed', error: 'spawn ENOENT' });
    await startMediaRender(request(), depsFor(manager));
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('releases the lease when a busy model is never freed, and never unloads it', async () => {
    const unloaded: string[] = [];
    const deps = depsFor(fakeManager(false), {
      lifecycle: {
        loadedModels: () => [{ name: 'worker', gpus: [2] }],
        isBusy: () => true,
        unloadModel: async (model) => {
          unloaded.push(model);
          return { unloaded: true };
        },
      },
      wait: () => Promise.resolve(),
      idleWaitMs: 20,
      idlePollMs: 5,
    });
    await expect(startMediaRender(request(), deps)).rejects.toThrow(/"worker" is still generating/);
    expect(unloaded).toEqual([]);
    expect(await leaseExists()).toBe(false);
  });

  it('holds one lease across a two-stage run and releases it after the last stage', async () => {
    const manager = fakeManager();
    const logs: string[] = [];
    const second = request({ engineId: 'ace_step' });
    const started = await startMediaRender(
      { ...request(), next: () => Promise.resolve(second) },
      depsFor(manager, { log: (line) => logs.push(line) }),
    );
    manager.resolve();
    // Stage 2 starts on the same lease, still naming the newest child.
    expect(await startedStages(manager, 2)).toBe(true);
    // The lease is re-attributed to the newest child: a failed transfer would
    // have logged it, and the record names that child rather than stage 1's.
    const transferred = await leaseNames(4242);
    expect(logs.join(' ')).not.toContain('still names this window');
    expect(transferred, 'the lease never named stage 2’s child').toBe(true);
    expect((await readLease()).pid).toBe(4242);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(started.executionId).toBe('exec-1');
    // The wait above can run for up to 25 s on a loaded machine, so the test gets
    // a ceiling of its own instead of the 5 s default.
  }, 40_000);

  it('ends the chain without rendering when the next stage cannot be prepared', async () => {
    const manager = fakeManager();
    await startMediaRender(
      {
        ...request(),
        next: () => Promise.reject(new Error('no Flamingo lyric text in this run')),
      },
      depsFor(manager),
    );
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(manager.starts.length).toBe(1);
  });

  it('guards the SECOND stage on its own free-VRAM check and never spawns it', async () => {
    // Review finding 1 (2026-12-14): the guard used to run only in
    // `startMediaRender`, i.e. before the FIRST stage. On the analyze→render
    // chain that measured the render engine's checkpoint and `min_free_vram_mb`
    // while Flamingo was the model about to start, and the stage that really
    // loads that checkpoint started unchecked — straight into an engine-level
    // out-of-memory with no refusal in the run notes.
    const manager = fakeManager();
    const logs: string[] = [];
    const notices: string[] = [];
    const guards: MediaGpuFreeingResult[] = [];
    const second = request({
      engineId: 'ace_step',
      vramGuard: async (freed) => {
        guards.push(freed);
        throw new Error('only 4,000 MB free on GPU 0; 15,000 MB is required to load h3');
      },
    });
    await startMediaRender(
      { ...request(), next: () => Promise.resolve(second) },
      depsFor(manager, {
        log: (line) => logs.push(line),
        notifyChainFailure: async (event) => {
          notices.push(event.reason);
        },
      }),
    );
    manager.resolve();
    // The chain continues on its own clock after the first stage's exit, so the
    // wait is on the lease: it is released only once the chain has stopped.
    expect(await leaseReleased()).toBe(true);
    expect(guards).toHaveLength(1);
    // No re-free: this lease has held the cards since stage 1 freed them, so the
    // stage-2 guard is handed stage 1's real freeing result — including why
    // nothing was freed — rather than a fresh one or an empty one.
    expect(guards[0]).toEqual({
      unloaded: [],
      untouched: [{ name: 'strata', reason: 'its GPUs do not overlap this engine' }],
    });
    expect(manager.starts).toHaveLength(1);
    expect(logs.join(' ')).toContain('refused by the free-VRAM check before it started');
    expect(logs.join(' ')).toContain('15,000 MB is required');
    // The chat asked for a track, so it hears why the chain stopped short of it.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('15,000 MB is required');
  }, 40_000);

  it('reports the reason to the chat when the chain ends before the render stage (BL-033)', async () => {
    // Only the final stage carries a notice, so a run that dies at its analysis
    // stage would otherwise leave the chat waiting for a wake that never comes.
    const manager = fakeManager();
    const notices: { conversationId: string; runId: string; reason: string }[] = [];
    await startMediaRender(
      {
        ...request(),
        next: () => Promise.reject(new Error('no Flamingo lyric text in this run')),
      },
      depsFor(manager, {
        notifyChainFailure: async (event) => {
          notices.push(event);
        },
      }),
    );
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ conversationId: 'conversation-1', runId: 'm-run-1' });
    expect(notices[0]?.reason).toContain('no Flamingo lyric text in this run');
  });

  it('never reports a run whose final stage completed, so the notice is not doubled', async () => {
    const manager = fakeManager();
    const notices: string[] = [];
    const second = request({ engineId: 'ace_step' });
    await startMediaRender(
      { ...request(), next: () => Promise.resolve(second) },
      depsFor(manager, {
        notifyChainFailure: async (event) => {
          notices.push(event.reason);
        },
      }),
    );
    manager.resolve();
    expect(await startedStages(manager, 2)).toBe(true);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(notices).toEqual([]);
  });

  it('reports a stage whose wait failed, and stays silent when the owner stopped the turn', async () => {
    const manager = fakeManager();
    const notices: string[] = [];
    const deps = depsFor(manager, {
      notifyChainFailure: async (event) => {
        notices.push(event.reason);
      },
    });
    manager.waitFinished = () => Promise.reject(new Error('execution vanished'));
    await startMediaRender({ ...request(), next: () => Promise.resolve(request()) }, deps);
    expect(await leaseReleased()).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('execution vanished');

    // The abort break is the owner's own stop: nothing to report there.
    const stopped = fakeManager();
    const stoppedNotices: string[] = [];
    const controller = new AbortController();
    stopped.waitFinished = () => {
      controller.abort();
      return Promise.resolve({ status: 'completed', exitCode: 0 });
    };
    await startMediaRender(
      { ...request(), abortSignal: controller.signal, next: () => Promise.resolve(request()) },
      depsFor(stopped, {
        notifyChainFailure: async (event) => {
          stoppedNotices.push(event.reason);
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // kept: the assertion is that a stopped turn reports no chain failure, and
    // an absence has no event to await — this window is the bound.
    expect(stoppedNotices).toEqual([]);
    expect(stopped.starts.length).toBe(1);
  });

  it('refuses to take the lease at all when another render holds it', async () => {
    const holder = await acquireMediaGpuLease('media:video:ltx25', 2, {
      leasePath,
      pid: 99,
      processStartTime: 111,
      lookupProcessStartTime: async (pid) => (pid === 99 ? 111 : undefined),
    });
    const deps = depsFor(fakeManager(false), {
      lookupProcessStartTime: async (pid) => (pid === 99 ? 111 : 1000),
    });
    await expect(startMediaRender(request(), deps)).rejects.toThrow(/one lock for every media GPU/);
    expect((await readLease()).pid).toBe(99);
    await holder.release();
  });

  it('holds the lease after an aborted wait, until the child itself is terminal', async () => {
    // Forge's rule for a background job: stopping the turn silences its notice
    // (`disarmNotify`), it does not kill the job. Handing the lease back while
    // this child still holds VRAM would let a second render start on top of it.
    let releases = 0;
    const manager = fakeManager();
    const controller = new AbortController();
    const deps = depsFor(manager, {
      acquireLease: async () => ({
        record: {
          pid: 10,
          process_start_time: 1_000,
          owner: 'media:video:ltx25',
          gpu: 2,
          started_at: new Date().toISOString(),
        },
        transfer: async () => undefined,
        release: async () => {
          releases += 1;
        },
      }),
    });
    await startMediaRender({ ...request(), abortSignal: controller.signal }, deps);
    controller.abort();
    // kept: the assertion is that the abort released nothing at all, and an
    // absence has no event to await — this window is the bound.
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Aborted, and the child is still running: the lease is still held.
    expect(releases).toBe(0);
    manager.resolve({ status: 'failed', exitCode: 1 });
    // The release lands when the child's terminal state reaches the chain.
    await vi.waitFor(() => expect(releases).toBe(1), { timeout: 1_000 });
    // Released once, and only now that the child is terminal.
    expect(releases).toBe(1);
    // kept: proving "once, not twice" — there is no event for the second
    // release that must not happen.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(releases).toBe(1);
  });

  it('starts no further stage once the turn is aborted', async () => {
    const manager = fakeManager();
    const logs: string[] = [];
    const controller = new AbortController();
    const second = request({ engineId: 'ace_step' });
    await startMediaRender(
      {
        ...request(),
        abortSignal: controller.signal,
        next: () => Promise.resolve(second),
      },
      depsFor(manager, { log: (line) => logs.push(line) }),
    );
    controller.abort();
    manager.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // kept: the point is that no second stage started, and an absence has no
    // event to await — this window is the bound.
    // The stage that was running was waited out; the cancelled turn starts none.
    expect(manager.starts.length).toBe(1);
    expect(logs.join(' ')).toContain('was stopped after stage 1');
    expect(await leaseReleased()).toBe(true);
  });

  it('wakes the chat only for the final stage of a two-stage run', async () => {
    const manager = fakeManager();
    const second = request({ engineId: 'ace_step' });
    await startMediaRender({ ...request(), next: () => Promise.resolve(second) }, depsFor(manager));
    manager.resolve();
    expect(await startedStages(manager, 2)).toBe(true);
    const analysisStage = manager.starts[0];
    const renderStage = manager.starts[1];
    // An MP3 analysis stage must not wake the chat with a "completed" notice.
    expect(analysisStage.notifyConversationId).toBeUndefined();
    expect(analysisStage.exitSummary).toBeUndefined();
    expect(renderStage.notifyConversationId).toBe('conversation-1');
    expect(typeof renderStage.exitSummary).toBe('function');
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('runs the finished-file hook once after the final child completes', async () => {
    const manager = fakeManager();
    const onFinished = vi.fn(async () => undefined);
    await startMediaRender(request({ onFinished }), depsFor(manager));
    manager.resolve({ status: 'completed', exitCode: 0 });
    expect(await leaseReleased()).toBe(true);
    expect(onFinished).toHaveBeenCalledOnce();
    expect(onFinished).toHaveBeenCalledWith({ status: 'completed', exitCode: 0 });
  });

  it('moves the analysis manifest aside so the notice reads the render stage', async () => {
    const manager = fakeManager();
    const second = request({ engineId: 'ace_step' });
    await startMediaRender({ ...request(), next: () => Promise.resolve(second) }, depsFor(manager));
    // The analysis stage completed, and wrote the manifest its stage owns.
    await fs.writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ run_id: 'm-run-1', engine: 'flamingo_dlt', status: 'completed' }),
      'utf8',
    );
    manager.resolve();
    expect(await startedStages(manager, 2)).toBe(true);
    // Kept as the analysis record, but renamed aside before the render spawns.
    expect(await fs.readFile(path.join(root, 'analysis-manifest.json'), 'utf8')).toContain(
      'completed',
    );
    await expect(fs.readFile(path.join(root, 'manifest.json'), 'utf8')).rejects.toThrow(/ENOENT/);
    // The render stage ends non-zero without writing a manifest of its own.
    manager.resolve({ status: 'failed', exitCode: 1 });
    expect(await leaseReleased()).toBe(true);
    const notice = await mediaOutcomeNotice(root);
    expect(notice.completed).toBe(false);
    expect(notice.lines.join(' ')).toContain('ended without a manifest');
  });

  it('does not start the next stage when the earlier manifest cannot be archived', async () => {
    const manager = fakeManager();
    const logs: string[] = [];
    await fs.mkdir(path.join(root, 'analysis-manifest.json'));
    await fs.writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ run_id: 'm-run-1', engine: 'flamingo_dlt', status: 'completed' }),
      'utf8',
    );
    const second = request({ engineId: 'ace_step' });
    await startMediaRender(
      { ...request(), next: () => Promise.resolve(second) },
      depsFor(manager, { log: (line) => logs.push(line) }),
    );
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(manager.starts).toHaveLength(1);
    expect(logs.join(' ')).toContain('The next stage was not started');
  });
});

describe('startMediaRender: the hand-off record says whether a child took over', () => {
  it('marks the run handed off once the child exists', async () => {
    const manager = fakeManager();
    const handoff = { handedOff: false };
    const started = await startMediaRender(request({ handoff }), depsFor(manager));
    expect(started.executionId).toBe('exec-1');
    // The caller that made this run folder may now leave it alone: a child owns
    // whatever is in it, and its manifest is still to come.
    expect(handoff.handedOff).toBe(true);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('leaves the run un-handed-off when the manager refuses before spawning', async () => {
    const manager = fakeManager();
    const view = (manager as { view?: Record<string, unknown> }).view as Record<string, unknown>;
    view.start = () => {
      throw new Error('the background manager refused the render');
    };
    const handoff = { handedOff: false };
    await expect(startMediaRender(request({ handoff }), depsFor(manager))).rejects.toThrow(
      /refused the render/,
    );
    // No child was ever made, so the folder the caller set up is the caller's to remove.
    expect(handoff.handedOff).toBe(false);
    expect(await leaseReleased()).toBe(true);
  });

  it('marks the run handed off when the manager throws after the child exists', async () => {
    const manager = fakeManager();
    const view = (manager as { view?: Record<string, unknown> }).view as Record<string, unknown>;
    view.start = (spec: BackgroundExecutionStartOptions) => {
      // The real shape of the defect: the spawn happened, the job keeper or the
      // record refused it, and the manager is now killing a child it never returns.
      spec.onSpawned?.(4242);
      throw new Error('the background manager refused to record the child');
    };
    const handoff = { handedOff: false };
    await expect(startMediaRender(request({ handoff }), depsFor(manager))).rejects.toThrow(
      /refused to record the child/,
    );
    // The child existed, and the manager's cleanup kill reports nothing it learned,
    // so this folder may still be being written by a live process: the caller has to
    // leave it alone rather than delete the evidence out from under it.
    expect(handoff.handedOff).toBe(true);
    expect(await leaseReleased()).toBe(true);
  });
});

/**
 * F-03 (2026-12-14): the free-VRAM guard used to run in the tool, before
 * `startMediaRender` unloaded anything, so a render was refused for want of memory
 * the tool had not yet tried to free — and its refusal told the agent to go stop
 * something else. The guard now runs here, after the free, and is told what the
 * free did so its refusal can say so too.
 */
describe('startMediaRender: the free-VRAM guard runs after the free', () => {
  it('unloads the overlapping model first, then guards with what it freed', async () => {
    const manager = fakeManager();
    const order: string[] = [];
    const deps = depsFor(manager, {
      lifecycle: {
        loadedModels: () => [{ name: 'coder', gpus: [2] }],
        isBusy: () => false,
        unloadModel: async (model) => {
          order.push(`unload:${model}`);
          return { unloaded: true };
        },
      },
      wait: async () => undefined,
    });
    const started = await startMediaRender(
      request({
        vramGuard: async (freed) => {
          order.push(`guard:${freed.unloaded.join('+') || 'nothing'}`);
        },
      }),
      deps,
    );
    expect(order).toEqual(['unload:coder', 'guard:coder']);
    expect(started.unloaded).toEqual(['coder']);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('refuses the render, releases the lease and spawns nothing when the guard refuses', async () => {
    const manager = fakeManager();
    const deps = depsFor(manager, { wait: async () => undefined });
    await expect(
      startMediaRender(
        request({
          vramGuard: async () => {
            throw new Error('only 958 MB free on GPU 2; 15,000 MB is required');
          },
        }),
        deps,
      ),
    ).rejects.toThrow(/only 958 MB free/);
    expect(manager.starts).toHaveLength(0);
    expect(await leaseExists()).toBe(false);
  });
});

/**
 * F-02 (2026-12-14): the delivery hook used to be called after the wake notice
 * had already been read, and the number of chats the file reached was thrown
 * away. The summary the runner hands the background manager now waits for the
 * hook, so the delivery report — written into the run notes — is part of what the
 * chat is woken with.
 */
describe('startMediaRender: the wake carries the delivery report', () => {
  async function completedManifest(): Promise<void> {
    await fs.writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({
        run_id: 'm-run-1',
        engine: 'ltx25',
        status: 'completed',
        outputs: [
          {
            path: 'output/clip.mp4',
            duration_seconds: 5.042,
            has_audio: true,
            audio_codec: 'aac',
            audio_duration_seconds: 5.01,
            silence: { result: 'no_silence_detected' },
          },
        ],
      }),
      'utf8',
    );
  }

  it('queues the file before the notice is read, so the wake line says what arrived', async () => {
    await completedManifest();
    const manager = fakeManager();
    // The hook reports; the runner writes. That split is the whole point: the
    // number of chats the file reached has to reach the run notes without the
    // notes write ever being able to make a finished delivery look failed.
    const onFinished = vi.fn(async () => ({
      label: 'clip',
      filePath: '/run/output/clip.mp4',
      chats: 2,
    }));
    await startMediaRender(request({ onFinished }), depsFor(manager));
    const spec = manager.starts[0];
    const summary = await spec.exitSummary!({
      status: 'completed',
      exitCode: 0,
    } as BackgroundExecutionCompletion);
    expect(onFinished).toHaveBeenCalledOnce();
    expect(summary).toContain('Delivery: the clip was queued to 2 remote chat(s)');
    expect(summary).toContain('audio aac 5.01s, no silent stretch (under -45 dB for 2 s+)');
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('calls a notes write that fails a notes failure, never a delivery failure', async () => {
    // Review finding 2 (2026-12-14): the report used to be written inside the
    // delivery's own `try`, so an EPERM here (a locked file, an antivirus pass)
    // logged "Completed output delivery failed" and appended "could not be queued
    // to any chat" — for a file that had in fact been queued.
    await completedManifest();
    const manager = fakeManager();
    const logs: string[] = [];
    const onFinished = vi.fn(async () => ({
      label: 'clip',
      filePath: '/run/output/clip.mp4',
      chats: 3,
    }));
    // A notes write that fails at once with an EPERM-shaped error, via the mocked
    // `appendRunNotes` (see the file header): the real `writeFileAtomic` reads
    // EPERM as rename contention and retries for its whole 2.5 s budget, which is
    // what tipped this test over the 5 s cap in a loaded full-CI run. What is
    // under test here is how the FAILURE is reported (a notes failure, never a
    // delivery failure); the retry budget itself is covered by
    // `AtomicWriteAsync.test.ts` and `AtomicWriteContention.test.ts`.
    appendRunNotesMock.fn.mockImplementationOnce(async () => {
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
        code: 'EPERM',
      });
    });
    await startMediaRender(
      request({ onFinished }),
      depsFor(manager, { log: (line) => logs.push(line) }),
    );
    await manager.starts[0].exitSummary!({
      status: 'completed',
      exitCode: 0,
    } as BackgroundExecutionCompletion);
    expect(appendRunNotesMock.fn).toHaveBeenCalledOnce();
    const joined = logs.join(' ');
    expect(joined).toContain('could not be written');
    expect(joined).toContain('delivery are unaffected');
    expect(joined).not.toContain('Completed output delivery failed');
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('runFinishedHookOnce: one hook, one delivery line, whichever caller arrives first', async () => {
    // Review finding 6 (2026-12-14). Both callers ask for the hook on the SAME
    // request object: the exit summary needs the delivery report before it reads
    // the run folder, and the wait calls it as a backstop. The guard lives in
    // `runFinishedHookOnce`, keyed on that object — so a second caller must reuse
    // the first one's promise rather than deliver the file twice or write the
    // report twice.
    //
    // After a Forge restart the request object is gone, so the hook never runs
    // again for that run: whether its file is ever reported depends on whether the
    // render child survives the restart or is reattached, which is outside this
    // module and unverified here.
    await completedManifest();
    const manager = fakeManager();
    const onFinished = vi.fn(async () => ({
      label: 'clip',
      filePath: '/run/output/clip.mp4',
      chats: 1,
    }));
    await startMediaRender(request({ onFinished }), depsFor(manager));
    await manager.starts[0].exitSummary!({
      status: 'completed',
      exitCode: 0,
    } as BackgroundExecutionCompletion);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
    expect(onFinished).toHaveBeenCalledOnce();
    const notes = await fs.readFile(path.join(root, 'render-notes.txt'), 'utf8');
    const lines = notes.split('\n').filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      'Delivery: the clip was queued to 1 remote chat(s) at /run/output/clip.mp4. ' +
        'Do not send_file it again.',
    );
  });

  it('still sends the notice when delivery throws, and says the files remain', async () => {
    await completedManifest();
    const manager = fakeManager();
    const logs: string[] = [];
    const onFinished = vi.fn(async () => {
      throw new Error('the video preview is outside the workspace');
    });
    await startMediaRender(
      request({ onFinished }),
      depsFor(manager, { log: (line) => logs.push(line) }),
    );
    const summary = await manager.starts[0].exitSummary!({
      status: 'completed',
      exitCode: 0,
    } as BackgroundExecutionCompletion);
    // A delivery that failed must not cost the chat the wake that tells it the
    // render finished: the manifest summary still comes back.
    expect(summary).toContain('Media run m-run-1: completed');
    expect(logs.join(' ')).toContain('Completed output delivery failed');
    expect(logs.join(' ')).toContain('the video preview is outside the workspace');
    // F-02: the log line was the ONLY record, and a chat never reads the log. The
    // failure has to reach the run notes, which is what the wake is built from.
    expect(summary).toContain('Delivery failed: the finished clip could not be queued');
    expect(summary).toContain('the video preview is outside the workspace');
    const notes = await fs.readFile(path.join(root, 'render-notes.txt'), 'utf8');
    expect(notes).toContain('Delivery failed: the finished clip could not be queued');
    expect(notes).toContain(`at ${root}: send_file from there, or give the user that path.`);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });
});

/**
 * F-02's other half: what the run notes say about delivery. The number of chats
 * `deliverMediaFile` reached is the whole point, and zero of them used to be
 * indistinguishable from two of them.
 */
describe('deliveryReportLine', () => {
  it('names the chats and the path when the file went out', () => {
    expect(deliveryReportLine({ label: 'clip', filePath: '/run/output/clip.mp4', chats: 2 })).toBe(
      'Delivery: the clip was queued to 2 remote chat(s) at /run/output/clip.mp4. ' +
        'Do not send_file it again.',
    );
  });

  it('says nothing arrived and where the file is, when the owner gave no reason', () => {
    const line = deliveryReportLine({
      label: 'track',
      filePath: '/run/output/track.mp3',
      chats: 0,
    });
    expect(line).toBe(
      'Delivery: the track was not queued — no remote chat is watching this turn. ' +
        'The file is on disk at /run/output/track.mp3: send_file it, or give the user that path.',
    );
  });

  it('passes through the owner’s own refusal reason instead of guessing', () => {
    // Review finding 5 (2026-12-14): every non-queued outcome used to print the
    // same "nothing watching or the file limit was spent" sentence, so a run
    // refused by the per-turn limit read exactly like one with no chat at all.
    const reason =
      'the per-turn file limit was already spent; the file is on disk at ' + '/run/output/clip.mp4';
    const line = deliveryReportLine({
      label: 'clip',
      filePath: '/run/output/clip.mp4',
      chats: 0,
      reason,
    });
    expect(line).toBe(`Delivery: the clip was not queued. ${reason}`);
    // The owner's sentence already names the path: ours must not repeat it.
    expect(line.split('/run/output/clip.mp4').length).toBe(2);
    expect(line).not.toContain('no remote chat is watching');
  });

  it('names the file for a run with no conversation attached', () => {
    // Review pass 2, item 1 (2026-12-14): the no-conversation report set `reason`
    // to a bare clause, and the reason branch prints the reason INSTEAD of the
    // sentence that carries the path — so the one case finding 4 was about, an
    // unattended job run, woke with "…was not queued. no conversation is attached
    // to this run, so nothing was queued." and no file to act on. A reason must
    // name the file; `noConversationDeliveryReason` is what builds it.
    const filePath = '/run/output/clip.mp4';
    const line = deliveryReportLine({
      label: 'clip',
      filePath,
      chats: 0,
      reason: noConversationDeliveryReason(filePath),
    });
    expect(line).toBe(
      'Delivery: the clip was not queued. No conversation is attached to this run, so ' +
        'nothing was queued. The file is on disk at /run/output/clip.mp4: send_file it, ' +
        'or give the user that path.',
    );
  });
});

/**
 * The foreground switch (owner's decision, 2026-12-14). When the model serving
 * this conversation wants one of the cards a render wants, a background render is
 * the measured failure: this chat's next step loads that model back onto the card
 * the render is working on. So the call waits instead, and must then carry
 * itself what a wake would have carried — and promise no wake it will never send.
 */
describe('startMediaRender: foreground when this chat’s own model wants the card', () => {
  async function completedManifest(): Promise<void> {
    await fs.writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({
        run_id: 'm-run-1',
        engine: 'ltx25',
        status: 'completed',
        outputs: [
          {
            path: 'output/clip.mp4',
            duration_seconds: 5.042,
            has_audio: true,
            audio_codec: 'aac',
            audio_duration_seconds: 5.01,
            silence: { result: 'no_silence_detected' },
          },
        ],
      }),
      'utf8',
    );
  }

  it('waits for the render inside the call, carries the notice, and schedules no wake', async () => {
    await completedManifest();
    const manager = fakeManager();
    const deps = depsFor(manager, { ownModel: ownModelWanting(true) });
    const pending = startMediaRender(request(), deps);
    expect(await startedStages(manager, 1)).toBe(true);
    manager.resolve();
    const started = await pending;
    expect(started.finished?.notice).toContain('clip.mp4');
    expect(started.finished?.elapsedMs).toBeGreaterThanOrEqual(0);
    // No wake for a render the caller is already sitting on: the child would
    // otherwise wake this chat a second time, right after it read this result.
    expect(manager.starts[0].notifyConversationId).toBeUndefined();
    // The lease is back by the time the call returns, not left to staleness.
    expect(await leaseExists()).toBe(false);
  });

  it('keeps the wake path when the own model wants none of the cards', async () => {
    const manager = fakeManager();
    const deps = depsFor(manager, { ownModel: ownModelWanting(false) });
    const started = await startMediaRender(request(), deps);
    expect(started.finished).toBeUndefined();
    expect(manager.starts[0].notifyConversationId).toBe('conversation-1');
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });

  it('waits for every stage of a two-stage foreground run before returning', async () => {
    const manager = fakeManager();
    const second = request({ engineId: 'ace_step' });
    const pending = startMediaRender(
      { ...request(), next: () => Promise.resolve(second) },
      depsFor(manager, { ownModel: ownModelWanting(true) }),
    );
    expect(await startedStages(manager, 1)).toBe(true);
    manager.resolve();
    expect(await startedStages(manager, 2)).toBe(true);
    // Still waiting: stage 2's child has not ended, and neither does the call.
    let returned = false;
    void pending.then(() => {
      returned = true;
    });
    // Drain pending callbacks; the call can only return once stage 2 resolves.
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    expect(manager.starts.map((spec) => spec.notifyConversationId)).toEqual([undefined, undefined]);
    manager.resolve();
    const started = await pending;
    expect(started.finished).toBeDefined();
    expect(await leaseReleased()).toBe(true);
  }, 20_000);

  it('returns at once when the turn is cancelled while it waits, and keeps the lease held', async () => {
    // Cancellation stops the WAIT, never the render: the child owns the card
    // until it ends, and a second render starting over it is the fault.
    const controller = new AbortController();
    const manager = fakeManager();
    const deps = depsFor(manager, { ownModel: ownModelWanting(true) });
    const pending = startMediaRender({ ...request(), abortSignal: controller.signal }, deps);
    expect(await startedStages(manager, 1)).toBe(true);
    controller.abort();
    const started = await pending;
    expect(started.cancelledWhileRendering).toBe(true);
    expect(started.finished).toBeUndefined();
    expect(await leaseExists()).toBe(true);
    manager.resolve();
    expect(await leaseReleased()).toBe(true);
  });
});
