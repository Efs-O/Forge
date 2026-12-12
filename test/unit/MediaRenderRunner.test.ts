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
import { acquireMediaGpuLease, type MediaGpuLeaseRecord } from '../../src/media/mediaGpuLease';
import type {
  BackgroundExecutionManager,
  BackgroundExecutionStartOptions,
  BackgroundExecutionStatus,
} from '../../src/tools/BackgroundExecutionManager';
import { mediaOutcomeNotice } from '../../src/tools/media/mediaManifest';
import {
  startMediaRender,
  type MediaRenderDeps,
  type MediaRenderRequest,
} from '../../src/tools/media/mediaRenderRunner';

void (null as unknown as BackgroundExecutionManager);

let root: string;
let leasePath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-runner-'));
  leasePath = path.join(root, 'media-gpu', 'lease.json');
});
afterEach(async () => {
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
