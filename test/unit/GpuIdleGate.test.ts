import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usesLocalGpu, isLocalModel } from '../../src/backend/ModelHeuristics';
import { JobsConfigSchema } from '../../src/config/jobsSchema';
import type { GpuGateConfig, ModelConfig } from '../../src/config/types';
import { AgentTaskRunner, type AgentTaskDeps } from '../../src/jobs/agentTask';
import {
  admitAndClaimRun,
  deferBusyTask,
  type AdmissionPool,
  type AdmissionTask,
} from '../../src/jobs/agentTaskAdmission';
import { gpuGateReason } from '../../src/jobs/gpuIdleGate';
import { JobScheduler } from '../../src/jobs/JobScheduler';
import { defaultState, JobStore } from '../../src/jobs/JobStore';
import { JobSchema, JobStateSchema, type Job } from '../../src/jobs/jobSchema';
import { PowerControl } from '../../src/system/PowerControl';
import type { ForgeHostStatus } from '../../src/sidebar/ForgeHostFacade';
import type {
  HostActivity,
  HostConversations,
  HostModels,
  HostSending,
} from '../../src/sidebar/hostFacadeRoles';
import { fakeBackendPool } from '../support/fakeBackendPool';
import type { GpuInfo } from '../../src/system/systemProbes';

/** The host the runner reads: conversations, sending, model control and activity. */
type AgentTaskHost = HostConversations & HostSending & HostModels & HostActivity;

const NOW = Date.parse('2026-10-01T12:00:00Z');
const localModel: ModelConfig = { name: 'local', gguf_path: 'local.gguf' };
const loopbackModel: ModelConfig = {
  name: 'strata',
  provider: 'openai-compatible',
  endpoint: 'http://localhost:8080/v1',
};
const gateConfig: GpuGateConfig = {
  gpus: [0],
  max_util_percent: 1,
  max_idle_vram_mb: 1024,
  sample_seconds: 15,
};

let root: string;
let store: JobStore;

function gpu(overrides: Partial<GpuInfo> = {}): GpuInfo {
  return {
    index: 0,
    name: 'GPU',
    memoryUsedMb: 0,
    memoryTotalMb: 16000,
    utilizationPercent: 0,
    temperatureC: 30,
    ...overrides,
  };
}

function options(overrides: Partial<Parameters<typeof gpuGateReason>[0]> = {}) {
  return {
    jobsRoot: root,
    model: localModel,
    gpuGate: gateConfig,
    loadedModels: () => [],
    now: vi.fn(() => NOW),
    probe: vi.fn(async () => [gpu()]),
    wait: vi.fn(async () => undefined),
    ...overrides,
  };
}

function job(): Job {
  return JobSchema.parse({
    version: 1,
    id: 'gpu-task',
    name: 'GPU task',
    schedule: { kind: 'interval', minutes: 15 },
    check: { kind: 'none' },
    on_change: { kind: 'notify' },
    action: { kind: 'agent_task', task: 'run locally' },
  });
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-gpu-gate-'));
  store = new JobStore(root);
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('usesLocalGpu', () => {
  it('preserves isLocalModel and recognizes only loopback openai-compatible endpoints', () => {
    expect(isLocalModel(localModel)).toBe(true);
    expect(isLocalModel(loopbackModel)).toBe(false);
    expect(usesLocalGpu(localModel)).toBe(true);
    expect(usesLocalGpu(loopbackModel)).toBe(true);
    expect(
      usesLocalGpu({
        name: 'remote',
        provider: 'openai-compatible',
        endpoint: 'https://models.example.test',
      }),
    ).toBe(false);
    expect(
      usesLocalGpu({
        name: 'spoof',
        provider: 'openai-compatible',
        endpoint: 'https://localhost.example.test',
      }),
    ).toBe(false);
    expect(usesLocalGpu({ name: 'cli', provider: 'cli' })).toBe(false);
  });
});

describe('jobs.gpu_gate schema', () => {
  it('requires a non-empty GPU list and defaults the other settings', () => {
    const parsed = JobsConfigSchema.parse({ gpu_gate: { gpus: [0, 1] } });
    if (!parsed?.gpu_gate) throw new Error('jobs config or gpu_gate missing');
    expect(parsed.gpu_gate).toEqual({
      gpus: [0, 1],
      max_util_percent: 1,
      max_idle_vram_mb: 1024,
      sample_seconds: 15,
    });
    expect(() => JobsConfigSchema.parse({ gpu_gate: { gpus: [] } })).toThrow();
  });
});

describe('gpu.hold', () => {
  it('defers local agent tasks for an empty hold file, even without gpu_gate', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    const result = await gpuGateReason(options({ gpuGate: undefined }), async () => undefined);
    expect(result).toMatch(/^GPU hold \(manual, since /u);
  });

  it('uses the hold reason and mtime', async () => {
    const holdPath = path.join(root, 'gpu.hold');
    await fs.promises.writeFile(holdPath, '{"reason":"training overnight"}');
    const mtime = new Date(NOW - 60_000);
    await fs.promises.utimes(holdPath, mtime, mtime);

    const result = await gpuGateReason(options({ gpuGate: undefined }), async () => undefined);
    expect(result).toBe(`GPU hold (training overnight, since ${mtime.toISOString()})`);
  });

  it('ignores a dead pid and an expired hold without preventing admission', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '{"reason":"old","pid":42}');
    const stale = await gpuGateReason(
      options({ gpuGate: undefined, processExists: () => false }),
      async () => undefined,
    );
    expect(stale).toBeUndefined();

    await fs.promises.writeFile(
      path.join(root, 'gpu.hold'),
      '{"reason":"old","until":"2026-10-01T11:59:59Z"}',
    );
    const expired = await gpuGateReason(options({ gpuGate: undefined }), async () => undefined);
    expect(expired).toBeUndefined();
  });

  it('fails closed on malformed content', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '{broken');
    await expect(gpuGateReason(options(), async () => undefined)).resolves.toMatch(
      /^unreadable GPU hold file: /u,
    );
  });

  it('does not load gpu.hold as a job definition', async () => {
    await store.saveJob(job());
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    await expect(store.loadAll()).resolves.toHaveLength(1);
    await expect(store.loadAll()).resolves.toMatchObject([{ job: { id: 'gpu-task' } }]);
  });

  it('does not gate cloud, CLI, or watch-only actions, but gates a loopback model', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    const remote = {
      name: 'remote',
      provider: 'openai-compatible',
      endpoint: 'https://models.example.test',
    } satisfies ModelConfig;
    const cli = { name: 'cli', provider: 'cli' } satisfies ModelConfig;
    for (const model of [remote, cli, undefined]) {
      const result = await gpuGateReason(options({ model }), async () => undefined);
      expect(result).toBeUndefined();
    }
    const localEndpoint = await gpuGateReason(
      options({ model: loopbackModel }),
      async () => undefined,
    );
    expect(localEndpoint).toMatch(/^GPU hold/u);
  });

  it('checks the hold before the cheap gates and the probe', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    const cheap = vi.fn(async () => 'slot busy');
    const probe = vi.fn(async () => [gpu()]);
    const result = await gpuGateReason(options({ probe }), cheap);
    expect(result).toMatch(/^GPU hold/u);
    expect(cheap).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('sampled GPU probe', () => {
  const sharedStrata: ModelConfig = {
    name: 'strata-iq2',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8092',
    model: 'iq2_xs',
    unload_path: '/unload',
  };

  it('shares only the exact loaded Strata model and its reported serving slots', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          service: 'strata',
          model: 'iq2_xs',
          loaded: true,
          concurrency: { serving: 2 },
          activity: { in_flight: 1 },
        }),
        { status: 200 },
      ),
    );
    const probe = vi.fn(async () => [gpu({ utilizationPercent: 95, memoryUsedMb: 14742 })]);
    const cheap = vi.fn(async () => undefined);
    const result = await gpuGateReason(options({ model: sharedStrata, fetchImpl, probe }), cheap);
    expect(result).toBeUndefined();
    expect(cheap).toHaveBeenCalledWith({ capacity: 2, inFlight: 1 });
    expect(probe).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls[0]![0].toString()).toBe('http://127.0.0.1:8092/v1/status');
  });

  it('keeps the GPU gate when the server serves a different quant', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          service: 'strata',
          model: 'iq3_s',
          loaded: true,
          concurrency: { serving: 2 },
          activity: { in_flight: 0 },
        }),
        { status: 200 },
      ),
    );
    const probe = vi.fn(async () => [gpu({ memoryUsedMb: 14742 })]);
    const cheap = vi.fn(async () => undefined);
    const result = await gpuGateReason(
      options({
        model: sharedStrata,
        fetchImpl,
        probe,
        gpuGate: { ...gateConfig, sample_seconds: 1 },
      }),
      cheap,
    );
    expect(result).toContain('14742 MiB in use by another process');
    expect(cheap).toHaveBeenCalledWith(undefined);
  });

  it('honors an explicit GPU hold before checking a shared model', async () => {
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await gpuGateReason(
      options({ model: sharedStrata, fetchImpl }),
      async () => undefined,
    );
    expect(result).toMatch(/^GPU hold/u);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops on the first over-limit sample', async () => {
    const probe = vi
      .fn<() => Promise<GpuInfo[]>>()
      .mockResolvedValueOnce([gpu()])
      .mockResolvedValueOnce([gpu()])
      .mockResolvedValueOnce([gpu()])
      .mockResolvedValueOnce([gpu()])
      .mockResolvedValueOnce([gpu({ utilizationPercent: 41 })]);
    const settings = options({ probe });

    const result = await gpuGateReason(settings, async () => undefined);
    expect(result).toBe('GPU 0 at 41% (limit 1%)');
    expect(probe).toHaveBeenCalledTimes(5);
    expect(settings.wait).toHaveBeenCalledTimes(4);
    expect(settings.now).toHaveBeenCalled();
  });

  it('admits after all configured samples remain clear', async () => {
    const probe = vi.fn(async () => [gpu()]);
    const settings = options({ probe });

    await expect(gpuGateReason(settings, async () => undefined)).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(15);
    expect(settings.wait).toHaveBeenCalledTimes(14);
  });

  it('checks VRAM only when Forge has no local model loaded', async () => {
    const probe = vi.fn(async () => [gpu({ memoryUsedMb: 14507 })]);
    const settings = options({ probe, gpuGate: { ...gateConfig, sample_seconds: 1 } });
    await expect(gpuGateReason(settings, async () => undefined)).resolves.toBe(
      'GPU 0 has 14507 MiB in use by another process (limit 1024)',
    );

    const loaded = options({
      probe,
      gpuGate: { ...gateConfig, sample_seconds: 1 },
      loadedModels: () => [localModel],
    });
    await expect(gpuGateReason(loaded, async () => undefined)).resolves.toBeUndefined();
  });

  it('fails closed on probe errors and missing GPU rows', async () => {
    await expect(
      gpuGateReason(
        options({ probe: async () => Promise.reject(new Error('nvidia-smi is not on PATH')) }),
        async () => undefined,
      ),
    ).resolves.toBe('nvidia-smi is not on PATH');
    await expect(
      gpuGateReason(options({ probe: async () => [gpu({ index: 1 })] }), async () => undefined),
    ).resolves.toBe('nvidia-smi returned no row for GPU 0');
  });

  it('does not probe when the optional gpu_gate is absent', async () => {
    const probe = vi.fn(async () => [gpu()]);
    const settings = options({ gpuGate: undefined, probe });
    await expect(gpuGateReason(settings, async () => undefined)).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('AgentTaskRunner GPU admission', () => {
  /** A typed host with no conversations. Only `status` and `createConversation`
   *  are read by the gates under test; the rest answer empty. */
  function fakeHost(createConversation: HostConversations['createConversation']): AgentTaskHost {
    const status: ForgeHostStatus = {
      activeConversationId: '',
      conversations: [],
      requestChains: [],
      streamingConversationIds: [],
      modelDemandConversationIds: [],
    };
    return {
      status: () => status,
      createConversation,
      send: vi.fn(),
      restoreConversation: vi.fn(),
      chatCapBlockers: () => [],
      getConversation: () => undefined,
      setConversationModel: async () => undefined,
      recentExchanges: () => [],
      cancel: async () => undefined,
      interrupt: async () => undefined,
      queueIntent: () => undefined,
      unloadModels: async () => undefined,
      unloadConversationModel: async () => ({ model: '', wasLoaded: false }),
      restartModel: async () => undefined,
      showConversationNotice: () => undefined,
      recordConversationNotice: () => false,
    };
  }

  /** A real `PowerControl` with every method the jobs code can reach replaced,
   *  so no test spawns powershell. A method left unstubbed fails the test. */
  function fakePower(): PowerControl {
    const power = new PowerControl();
    vi.spyOn(power, 'holdAwake').mockImplementation(() => ({
      kill: () => undefined,
      dispose: () => undefined,
    }));
    vi.spyOn(power, 'setScheduledWakes').mockResolvedValue(undefined);
    vi.spyOn(power, 'suspend').mockRejectedValue(new Error('suspend not stubbed here'));
    vi.spyOn(power, 'idleSinceResume').mockRejectedValue(new Error('idle not stubbed here'));
    return power;
  }

  function runnerDeps(
    probe: NonNullable<AgentTaskDeps['gpuGate']>['probe'],
    wait: NonNullable<AgentTaskDeps['gpuGate']>['wait'],
    signal: AbortSignal,
    createConversation: HostConversations['createConversation'],
  ): AgentTaskDeps {
    const host = fakeHost(createConversation);
    return {
      store,
      power: fakePower(),
      host: () => host,
      pool: () => fakeBackendPool(),
      defaultModel: () => 'local',
      outboxDir: store.outboxDir,
      notifyLocal: vi.fn(),
      busy: () => undefined,
      externalTurnHolds: () => [],
      now: () => NOW,
      gpuGate: {
        config: () => ({ ...gateConfig, sample_seconds: 2 }),
        model: () => localModel,
        loadedModels: () => [],
        signal: () => signal,
        probe,
        wait,
      },
    };
  }

  it('defers on a hold without creating a conversation', async () => {
    await store.saveJob(job());
    await fs.promises.writeFile(path.join(root, 'gpu.hold'), '');
    const createConversation = vi.fn();
    const controller = new AbortController();
    const runner = new AgentTaskRunner(
      runnerDeps(
        async () => [gpu()],
        async () => undefined,
        controller.signal,
        createConversation,
      ),
    );

    await runner.run({ job: job(), state: JobStateSchema.parse({}) }, false);

    const state = (await store.load('gpu-task'))!.state;
    expect(state.task_pending).toBe(true);
    expect(state.task_pending_reason).toMatch(/^GPU hold/u);
    expect(createConversation).not.toHaveBeenCalled();
    expect(await store.readRuns('gpu-task')).toEqual([]);
  });

  it('turns scheduler cancellation into a pending deferral, not a failed run', async () => {
    await store.saveJob(job());
    const controller = new AbortController();
    const probe = vi.fn(async () => [gpu()]);
    const wait = vi.fn(async () => {
      controller.abort();
      throw new Error('scheduler disposed');
    });
    const createConversation = vi.fn();
    const runner = new AgentTaskRunner(
      runnerDeps(probe, wait, controller.signal, createConversation),
    );

    await runner.run({ job: job(), state: JobStateSchema.parse({}) }, false);

    const state = (await store.load('gpu-task'))!.state;
    expect(state.task_pending).toBe(true);
    expect(state.task_pending_reason).toBe('GPU probe aborted');
    expect(probe).toHaveBeenCalledOnce();
    expect(createConversation).not.toHaveBeenCalled();
    expect(await store.readRuns('gpu-task')).toEqual([]);
  });

  it('aborts the active sample when the scheduler is disposed', async () => {
    await store.saveJob(job());
    let notifyWaitStarted: () => void = () => undefined;
    const waitStarted = new Promise<void>((resolve) => {
      notifyWaitStarted = resolve;
    });
    const probe = vi.fn(async () => [gpu()]);
    const wait = vi.fn(
      (_ms: number, signal?: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          notifyWaitStarted();
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const createConversation = vi.fn();
    const deps = runnerDeps(probe, wait, new AbortController().signal, createConversation);
    const scheduler = new JobScheduler({
      store,
      power: fakePower(),
      getConfig: () => ({ allowedHosts: [], maxConcurrent: 1, gpuGate: gateConfig }),
      workspaceId: 'workspace',
      instanceId: 'scheduler',
      leaseDirectory: root,
      now: () => new Date(NOW),
      agentTask: deps,
    });
    const originalPatchState = store.patchState.bind(store);
    let notifyPending: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      notifyPending = resolve;
    });
    vi.spyOn(store, 'patchState').mockImplementation((id, patch) => {
      originalPatchState(id, patch);
      if (patch.task_pending) notifyPending();
    });

    try {
      await scheduler.start({ immediate: false });
      await scheduler.tick();
      await waitStarted;
      await scheduler.stop();
      await pending;

      expect((await store.load('gpu-task'))!.state.task_pending_reason).toBe('GPU probe aborted');
      expect(createConversation).not.toHaveBeenCalled();
      expect(await store.readRuns('gpu-task')).toEqual([]);
    } finally {
      await scheduler.stop();
    }
  });
});

describe('pending GPU reason and TTL', () => {
  it('writes the latest reason in the one-time TTL skip row', async () => {
    const definition = job();
    await store.saveJob(definition);
    const reason = 'GPU hold (manual, since 2026-10-01T08:00:00.000Z)';
    const state = JobStateSchema.parse({
      ...defaultState(),
      task_pending: true,
      task_pending_since: NOW,
      task_pending_reason: reason,
    });

    await deferBusyTask(
      store,
      { job: definition, state },
      NOW + 16 * 60_000,
      false,
      'GPU 0 at 41% (limit 1%)',
    );

    const runs = await store.readRuns(definition.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.summary).toBe(`skipped: busy (pending 16 min; GPU 0 at 41% (limit 1%))`);
    expect((await store.load(definition.id))!.state.task_pending_reason).toBeNull();
  });
});

describe('VRAM held by a configured engine', () => {
  const strata3060: ModelConfig = {
    name: 'strata-3060',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8092',
    model: 'qwen4-3060',
    unload_path: '/unload',
    gpus: [2],
  };
  const gpu2Gate: GpuGateConfig = {
    gpus: [2],
    max_util_percent: 1,
    max_idle_vram_mb: 2048,
    sample_seconds: 1,
  };
  // The engine's /v1/status cannot be read, as when its status call fails.
  const statusDown = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
  const card2 =
    (memoryUsedMb: number, utilizationPercent = 0) =>
    async (): Promise<GpuInfo[]> => [gpu({ index: 2, memoryUsedMb, utilizationPercent })];
  const idle = async (): Promise<undefined> => undefined;
  const otherProcess = 'GPU 2 has 11276 MiB in use by another process (limit 2048)';

  function gate(overrides: Partial<Parameters<typeof gpuGateReason>[0]> = {}) {
    return options({
      model: strata3060,
      gpuGate: gpu2Gate,
      fetchImpl: statusDown,
      probe: card2(11276),
      ...overrides,
    });
  }

  it("admits when the job's own engine holds the VRAM of its card", async () => {
    const runningEngines = vi.fn(async () => [strata3060]);
    await expect(gpuGateReason(gate({ runningEngines }), idle)).resolves.toBeUndefined();
    expect(runningEngines).toHaveBeenCalledTimes(1);
  });

  it('admits when a running engine on that card holds it, started by another window', async () => {
    const runningEngines = async () => [strata3060];
    await expect(
      gpuGateReason(gate({ model: localModel, runningEngines }), idle),
    ).resolves.toBeUndefined();
  });

  it('still defers VRAM held by a non-Forge process on that card', async () => {
    await expect(gpuGateReason(gate({ runningEngines: async () => [] }), idle)).resolves.toBe(
      otherProcess,
    );
  });

  it('does not let an engine on other cards excuse this card', async () => {
    const runningEngines = async () => [{ ...strata3060, gpus: [0, 1] }];
    await expect(gpuGateReason(gate({ runningEngines }), idle)).resolves.toBe(otherProcess);
  });

  it('does not let a remote engine excuse a local card, even when it names that card', async () => {
    const remote = { ...strata3060, endpoint: 'http://192.168.1.20:8092' };
    await expect(gpuGateReason(gate({ runningEngines: async () => [remote] }), idle)).resolves.toBe(
      otherProcess,
    );
  });

  it('passes the abort signal to the engine read and reports an abort, not another process', async () => {
    const controller = new AbortController();
    const runningEngines = vi.fn(async (signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return [];
    });
    await expect(
      gpuGateReason(gate({ signal: controller.signal, runningEngines }), idle),
    ).resolves.toBe('GPU probe aborted');
    expect(runningEngines).toHaveBeenCalledTimes(1);
  });

  it('still defers a busy card even when its own engine is running', async () => {
    const runningEngines = async () => [strata3060];
    await expect(
      gpuGateReason(gate({ probe: card2(11276, 60), runningEngines }), idle),
    ).resolves.toBe('GPU 2 at 60% (limit 1%)');
  });

  it('reads no engine while the card is under its VRAM limit', async () => {
    const runningEngines = vi.fn(async () => [strata3060]);
    await expect(
      gpuGateReason(gate({ probe: card2(100), runningEngines }), idle),
    ).resolves.toBeUndefined();
    expect(runningEngines).not.toHaveBeenCalled();
  });

  it('lets a loaded local model excuse only the cards it uses', async () => {
    const loaded = { ...strata3060, gpus: [0, 1] };
    await expect(gpuGateReason(gate({ loadedModels: () => [loaded] }), idle)).resolves.toBe(
      otherProcess,
    );
  });
});

describe('user-quiet gate by GPU', () => {
  // No unload_path: admission then makes no status read of its own (`admitAndClaimRun`
  // has no fetch injection), so the test never reaches a real server on :8092.
  const job3060: ModelConfig = {
    name: 'job-3060',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8092',
    model: 'qwen4-3060',
    gpus: [2],
  };
  const multi: ModelConfig = {
    name: 'strata-multi',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8091',
    model: 'qwen4-multi',
    gpus: [0, 1],
  };
  const anyCard: ModelConfig = {
    name: 'strata-any',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8093',
    model: 'qwen4-any',
  };
  const cloud: ModelConfig = {
    name: 'cloud-model',
    provider: 'openrouter',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'cloud-x',
  };
  const models = new Map([job3060, multi, anyCard, cloud].map((m) => [m.name, m]));

  /** Admit the 3060 job while one chat was updated two minutes ago. */
  async function admit(activeModel: string | null, defaultModel?: string) {
    await store.saveJob(job());
    const gpuGate = {
      config: () => ({ ...gpu2Gate, sample_seconds: 1 }),
      model: (name: string) => models.get(name),
      loadedModels: () => [],
      activeModel: () => defaultModel,
      probe: async () => [gpu({ index: 2 })],
      wait: async () => undefined,
    };
    const pool: AdmissionPool = { loadedModelsExcept: () => [], parallelCapacity: () => 1 };
    const status: ForgeHostStatus = {
      activeConversationId: 'lane-a',
      conversations: [
        {
          id: 'lane-a',
          title: 'Lane A',
          archived: false,
          activeModel,
          updatedAt: NOW - 120_000,
          requestCount: 0,
          toolCallCount: 0,
          compactCount: 0,
          activeMs: 0,
          clanker: false,
        },
      ],
      requestChains: [],
      streamingConversationIds: [],
      modelDemandConversationIds: [],
    };
    const task: AdmissionTask = {
      jobFile: { job: job(), state: JobStateSchema.parse({}) },
      jobModel: job3060.name,
      startedAt: NOW,
      wasLate: false,
      pool,
      host: { status: () => status },
    };
    return admitAndClaimRun(
      { store, gpuGate, externalTurnHolds: () => [], now: () => NOW },
      task,
      {},
    );
  }

  const gpu2Gate: GpuGateConfig = {
    gpus: [2],
    max_util_percent: 1,
    max_idle_vram_mb: 2048,
    sample_seconds: 1,
  };

  it('admits a job on GPU 2 while a chat on GPUs 0,1 was active', async () => {
    await expect(admit('strata-multi')).resolves.not.toBeUndefined();
  });

  it('admits a job on GPU 2 while a recent cloud-model chat was active', async () => {
    await expect(admit('cloud-model')).resolves.not.toBeUndefined();
  });

  it('still defers for a chat whose model cannot be resolved', async () => {
    await expect(admit('unknown-model')).resolves.toBeUndefined();
  });

  it('defers while a chat on the same card was active, naming that chat', async () => {
    await expect(admit('job-3060')).resolves.toBeUndefined();
    const reason = (await store.load('gpu-task'))!.state.task_pending_reason;
    expect(reason).toBe(`the user was active 2 min ago in chat 'Lane A' on "job-3060"`);
  });

  it('defers while a chat on a model with no gpus line was active', async () => {
    await expect(admit('strata-any')).resolves.toBeUndefined();
  });

  it('admits while a chat with no pinned model runs on the default card elsewhere', async () => {
    await expect(admit(null, 'strata-multi')).resolves.not.toBeUndefined();
  });

  it('defers while a chat with no pinned model runs on the job default card', async () => {
    await expect(admit(null, 'job-3060')).resolves.toBeUndefined();
  });
});
