import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { usesLocalGpu } from '../backend/ModelHeuristics';
import { gpusOverlap } from '../backend/poolAcquisition';
import { sharedModelSlots, type SharedModelSlots } from '../backend/strataStatus';
import { describeProbeFailure, probeGpus, type GpuInfo } from '../system/systemProbes';
import type { GpuGateConfig, ModelConfig } from '../config/types';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { parseJson } from '../util/jsonInput';
import { errorCode } from '../util/errorCode';

const GpuHoldSchema = z.object({
  reason: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  until: z.string().datetime({ offset: true }).optional(),
});

interface GpuIdleGateOptions {
  jobsRoot: string;
  model: ModelConfig | undefined;
  gpuGate: GpuGateConfig | undefined;
  loadedModels: () => readonly ModelConfig[];
  runningEngines?: (signal?: AbortSignal) => Promise<readonly ModelConfig[]>;
  signal?: AbortSignal;
  now?: () => number;
  probe?: (signal?: AbortSignal) => Promise<GpuInfo[]>;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  processExists?: (pid: number) => boolean;
  fetchImpl?: typeof fetch;
}

type HoldResult = { blocked: true; reason: string } | { blocked: false };

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw err;
  }
}

function formatGpuHold(mtimeMs: number, reason: string): string {
  const safeReason = reason.trim().replace(/\s+/gu, ' ') || 'manual';
  return `GPU hold (${safeReason}, since ${new Date(mtimeMs).toISOString()})`;
}

async function readGpuHold(
  jobsRoot: string,
  now: number,
  pidIsRunning: (pid: number) => boolean,
): Promise<HoldResult> {
  const holdPath = path.join(jobsRoot, 'gpu.hold');
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(holdPath);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { blocked: false };
    return {
      blocked: true,
      reason: `unreadable GPU hold file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let raw: string;
  try {
    raw = await fs.promises.readFile(holdPath, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { blocked: false };
    return {
      blocked: true,
      reason: `unreadable GPU hold file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!raw.trim()) return { blocked: true, reason: formatGpuHold(stat.mtimeMs, 'manual') };

  const json = parseJson(raw);
  if (!json.ok) {
    return {
      blocked: true,
      reason: `unreadable GPU hold file: ${describeError(json.error)}`,
    };
  }
  const result = GpuHoldSchema.safeParse(json.value);
  if (!result.success) {
    return { blocked: true, reason: `unreadable GPU hold file: ${result.error.message}` };
  }

  if (result.data.pid !== undefined) {
    let running: boolean;
    try {
      running = pidIsRunning(result.data.pid);
    } catch (err) {
      return {
        blocked: true,
        reason: `unreadable GPU hold file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!running) {
      const reason = `stale GPU hold from pid ${result.data.pid} ignored`;
      getLogger().info(`[GpuIdleGate] ${reason}`);
      return { blocked: false };
    }
  }
  if (result.data.until !== undefined && Date.parse(result.data.until) <= now) {
    const reason = 'expired GPU hold ignored';
    getLogger().info(`[GpuIdleGate] ${reason}`);
    return { blocked: false };
  }
  return {
    blocked: true,
    reason: formatGpuHold(stat.mtimeMs, result.data.reason ?? 'manual'),
  };
}

function abortError(): Error {
  const err = new Error('GPU probe aborted');
  err.name = 'AbortError';
  return err;
}

function waitOneSecond(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortReason(err: unknown, signal?: AbortSignal): string {
  return signal?.aborted || (err instanceof Error && err.name === 'AbortError')
    ? 'GPU probe aborted'
    : describeProbeFailure(err);
}

interface CardCheck {
  index: number;
  gpus: readonly GpuInfo[];
  config: GpuGateConfig;
  loaded: readonly ModelConfig[];
  engineRunsOn: (index: number) => Promise<boolean>;
  signal: AbortSignal | undefined;
}

/** Why card `index` defers the job on this sample, or `undefined` when it may run. */
async function cardProblem(check: CardCheck): Promise<string | undefined> {
  const { index, config, loaded, engineRunsOn, signal } = check;
  const gpu = check.gpus.find((entry) => entry.index === index);
  if (!gpu) return `nvidia-smi returned no row for GPU ${index}`;
  if (gpu.utilizationPercent === null) return `nvidia-smi returned no utilization for GPU ${index}`;
  if (gpu.utilizationPercent > config.max_util_percent) {
    return `GPU ${index} at ${gpu.utilizationPercent}% (limit ${config.max_util_percent}%)`;
  }
  // VRAM is excused per card: a loaded local model or a running engine that
  // includes this GPU. A card with no such owner must be idle, or it defers.
  if (loaded.some((model) => gpusOverlap([index], model.gpus))) return undefined;
  if (gpu.memoryUsedMb === null) return `nvidia-smi returned no VRAM usage for GPU ${index}`;
  if (gpu.memoryUsedMb <= config.max_idle_vram_mb || (await engineRunsOn(index))) return undefined;
  // An aborted engine read answers "no engine"; say the probe was aborted, not
  // that another process holds the card.
  if (signal?.aborted) return 'GPU probe aborted';
  return `GPU ${index} has ${gpu.memoryUsedMb} MiB in use by another process (limit ${config.max_idle_vram_mb})`;
}

async function probeGate(
  options: GpuIdleGateOptions,
  listed: readonly number[],
): Promise<string | undefined> {
  const config = options.gpuGate;
  if (!config) return undefined;
  const probe = options.probe ?? probeGpus;
  const wait = options.wait ?? waitOneSecond;
  const loaded = options.loadedModels().filter(usesLocalGpu);
  // One reachability read per admission, made only when a card is over its VRAM
  // limit: an engine that answers now and covers that card holds the VRAM for Forge.
  let engines: Promise<readonly ModelConfig[]> | undefined;
  // Same local-GPU filter as `loaded`: a remote engine never holds this box's VRAM.
  const engineRunsOn = async (index: number): Promise<boolean> => {
    engines ??= options.runningEngines?.(options.signal) ?? Promise.resolve([]);
    return (await engines).filter(usesLocalGpu).some((model) => gpusOverlap([index], model.gpus));
  };
  for (let sample = 0; sample < config.sample_seconds; sample++) {
    if (options.signal?.aborted) return 'GPU probe aborted';
    let gpus: GpuInfo[];
    try {
      gpus = await probe(options.signal);
    } catch (err) {
      return abortReason(err, options.signal);
    }
    if (options.signal?.aborted) return 'GPU probe aborted';
    for (const index of listed) {
      const problem = await cardProblem({
        index,
        gpus,
        config,
        loaded,
        engineRunsOn,
        signal: options.signal,
      });
      if (problem) return problem;
    }
    if (sample + 1 < config.sample_seconds) {
      try {
        await wait(1000, options.signal);
      } catch (err) {
        return abortReason(err, options.signal);
      }
    }
  }
  return undefined;
}

/**
 * Decide whether this local-model task may start. The callback runs after the
 * explicit hold and before the expensive sampled probe, preserving admission
 * order without duplicating the existing slot and user-quiet gates.
 */
export async function gpuGateReason(
  options: GpuIdleGateOptions,
  checkCheapGates: (slots?: SharedModelSlots) => Promise<string | undefined>,
): Promise<string | undefined> {
  const localGpu = usesLocalGpu(options.model);
  if (localGpu) {
    const hold = await readGpuHold(
      options.jobsRoot,
      (options.now ?? Date.now)(),
      options.processExists ?? processExists,
    );
    if (hold.blocked) return hold.reason;
  }

  const slots = localGpu
    ? await sharedModelSlots(options.model, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : undefined;
  const cheapReason = await checkCheapGates(slots);
  if (cheapReason !== undefined) return cheapReason;
  if (!localGpu) return undefined;

  // A verified request to the already-resident model uses its free serving
  // slot; total GPU use includes that model and cannot identify its owner.
  if (slots) return undefined;

  const gpuGate = options.gpuGate;
  if (!gpuGate) return undefined;
  return probeGate(options, gpuGate.gpus);
}
