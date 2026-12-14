import * as path from 'path';
import type { SdcppImageBackendConfig } from '../../config/types';
import { abortableSleep } from '../../util/abortableSleep';
import { describeProbeFailure, probeGpus, type GpuInfo } from '../../system/systemProbes';
import { freedContextFor, type MediaGpuFreeingResult } from '../media/mediaGpuFreeing';
import { alternativeText } from './sdcppErrors';

/** Shared fail-closed VRAM gate for both sd-server request paths; an unavailable probe refuses, and the gate runs before spawn. */
export interface VramGateRequest {
  backend: SdcppImageBackendConfig;
  /** Named in every refusal (refusals name the alternative). */
  alternatives: readonly string[];
  /** Injectable: the real probe spawns nvidia-smi. */
  probe?: () => Promise<GpuInfo[]>;
  /** F-22 seam, forwarded to the device gate; absent = check only. */
  freeing?: VramGateFreeing;
}

/**
 * The free-on-refusal seam (F-22, 2026-12-14). A card that is busy while
 * something else renders can be free seconds later, so a gate that would refuse
 * runs the free once — the same idle wait as the video path, never this
 * conversation's own model — and re-reads the card with what the free did. The
 * refusal then answers for itself instead of telling the agent to stop a model
 * the tool has just refused to stop. Absent: the gate only checks, exactly as
 * before.
 */
export interface VramGateFreeing {
  /** The cards the render wants; the free unloads the models that overlap them. */
  cards: readonly number[];
  /** Unload every overlapping model this conversation does not own. */
  free: () => Promise<MediaGpuFreeingResult>;
  /** Injectable settle timer after an unload; the default is a short real sleep. */
  settle?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

/** Let the driver's reclaim land before the re-gate reads the card — the same value the video render path waits with. */
const VRAM_SETTLE_MS = 500;

/** Common VRAM-gate inputs let sd-server and the one-shot upscaler share one fail-closed probe, GPU lookup, and free-memory calculation. */
export interface VramGateSubject {
  /** Names the subject at the head of every refusal. */
  label: string;
  /** Config key a refusal points at when the CUDA index does not exist. */
  configKey: string;
  /** Override for callers whose device list has a plural config key. */
  deviceConfigKey?: string;
  /** CUDA ordinal the spawn would pin with `CUDA_VISIBLE_DEVICES`. */
  cudaDevice: number;
  /** Floor on free memory. Required, never defaulted: a gate that guesses lies. */
  minFreeVramMb: number;
  /** Weights the room is needed for; only the basename is quoted. */
  modelPath: string;
  /** Named in every refusal (refusals name the alternative). */
  alternatives: readonly string[];
  /** A non-image caller can name its own alternative wording. */
  alternativeMessage?: string;
  /** Phrase for "nothing ran", lower-case, e.g. `no image was generated`. */
  nothingRan: string;
  /** What to stop, named in the too-little-VRAM refusal. */
  holdersHint: string;
  /**
   * Sentences for a caller that had already tried to free the card before asking:
   * what it freed, what it refused to free and why. A refusal that says "stop
   * whatever holds that card" while the tool has just refused to free the chat
   * model holding it is the refusal that sends the agent chasing.
   */
  freedContext?: string;
  /**
   * True when the thing still holding the card is the model serving this very
   * conversation, which no media tool may unload. The refusal then drops the
   * "stop whatever holds that card" advice: the agent cannot stop its own chat
   * model, and being told to try is the part of the refusal that was wrong.
   *
   * The caller sets it from overlap, not from exclusivity, so it is also true when
   * something outside Forge holds part of the same card — a stopped-when-idle
   * server, a ComfyUI left running. The advice is dropped there too, which is the
   * conservative direction: `freedContext` is the sentence that names the own
   * model and says what was freed, so the refusal still says who is on the card
   * even when it stops telling the agent to go stop them.
   */
  ownModelHoldsCard?: boolean;
  /** Injectable: the real probe spawns nvidia-smi. */
  probe?: () => Promise<GpuInfo[]>;
  /** F-22: free once on refusal, then re-gate. Absent = check only. */
  freeing?: VramGateFreeing;
}

export interface VramGateDevicesRequest extends Omit<VramGateSubject, 'cudaDevice'> {
  cudaDevices: readonly number[];
}

export async function assertVramAvailable(request: VramGateRequest): Promise<void> {
  const { backend, alternatives } = request;
  await assertDeviceVramAvailable({
    label: backend.name,
    configKey: `image_generation.backends.${backend.name}`,
    cudaDevice: backend.cuda_device,
    minFreeVramMb: backend.min_free_vram_mb,
    modelPath: backend.diffusion_model,
    alternatives,
    nothingRan: 'no image was generated',
    holdersHint: 'whisper, a mmproj, another server',
    ...(request.probe ? { probe: request.probe } : {}),
    ...(request.freeing ? { freeing: request.freeing } : {}),
  });
}

/** Gate every configured device through the same probe and free-memory check. */
export async function assertDevicesVramAvailable(request: VramGateDevicesRequest): Promise<void> {
  const { cudaDevices, ...subject } = request;
  if (cudaDevices.length === 0) {
    throw new Error(`${subject.label}: no CUDA devices are configured, so ${subject.nothingRan}.`);
  }
  for (const cudaDevice of cudaDevices) {
    await assertDeviceVramAvailable({ ...subject, cudaDevice });
  }
}

/** The gate itself. See `VramGateSubject` for what each field is for. */
export async function assertDeviceVramAvailable(subject: VramGateSubject): Promise<void> {
  const short = await shortVramRefusal(subject);
  if (!short) return;
  const freeing = subject.freeing;
  if (!freeing) throw short;
  // F-22: free on refusal, not before every render — an image render takes
  // seconds while unloading a Forge model costs a minutes-long reload. The free
  // runs once; the re-gate carries what it did, so the refusal (or the render
  // that follows) answers for the card instead of sending the agent chasing.
  const freed = await freeing.free();
  if (freed.unloaded.length > 0) {
    // Let the freed memory land before the re-gate reads the card: an unload
    // answers when the engine confirms it, and the driver's reclaim comes a
    // moment later. Nothing was unloaded, nothing to wait for.
    await (freeing.settle ?? abortableSleep)(VRAM_SETTLE_MS, freeing.signal);
  }
  // One wording for every gate that refuses after a free: this one and the media
  // runner's guard answer for the same card in the same sentences, so a refusal
  // cannot read two ways depending on which check fired (review 4d8a1722).
  const gate = freedContextFor(freed, freeing.cards);
  const again = await shortVramRefusal({
    ...subject,
    freedContext: gate.text,
    ...(gate.ownModelHoldsCard ? { ownModelHoldsCard: true } : {}),
  });
  if (again) throw again;
}

/**
 * The check alone: a probe that cannot read, a card that does not exist, or
 * figures the driver will not give throw here — none of those is something the
 * free can fix. The too-little-VRAM refusal is RETURNED, so the free-on-refusal
 * seam can run the check once, free, and run it again.
 */
async function shortVramRefusal(subject: VramGateSubject): Promise<Error | undefined> {
  const { label, configKey, cudaDevice, minFreeVramMb, alternatives, nothingRan } = subject;
  const alternative = subject.alternativeMessage ?? alternativeText(alternatives);
  let gpus: GpuInfo[];
  try {
    gpus = await (subject.probe ?? probeGpus)();
  } catch (error) {
    throw new Error(
      `${label}: could not check free VRAM on CUDA device ${cudaDevice} ` +
        `(${describeProbeFailure(error)}), so ${nothingRan}. Fix the probe, or use ` +
        `${alternative}.`,
    );
  }
  const gpu = gpus.find((entry) => entry.index === cudaDevice);
  if (!gpu) {
    const seen =
      gpus.map((entry) => `${entry.index} (${entry.name})`).join(', ') || 'no GPUs at all';
    throw new Error(
      `${label}: nvidia-smi reported ${seen}, so there is no GPU at index ` +
        `${cudaDevice}. Set ${subject.deviceConfigKey ?? `${configKey}.cuda_device`} to one of them, or use ` +
        `${alternative}.`,
    );
  }
  if (gpu.memoryTotalMb === null || gpu.memoryUsedMb === null) {
    const sentence = `${nothingRan.charAt(0).toUpperCase()}${nothingRan.slice(1)}`;
    throw new Error(
      `${label}: nvidia-smi gave no memory figures for GPU ${gpu.index} (${gpu.name}), so Forge ` +
        `cannot tell whether ${minFreeVramMb.toLocaleString()} MB is free. ${sentence}; use ` +
        `${alternative}.`,
    );
  }
  const free = gpu.memoryTotalMb - gpu.memoryUsedMb;
  if (free >= minFreeVramMb) return undefined;
  // The free figure is a snapshot taken for this refusal, not a standing
  // reservation: a card that is busy while something else renders can be free
  // seconds later. Saying "as of this read" is what tells the agent that
  // freeing the card and retrying is a real option.
  const head =
    `${label}: only ${free.toLocaleString()} MB free on GPU ${gpu.index} (${gpu.name}) as of this ` +
    `nvidia-smi read; ` +
    `${minFreeVramMb.toLocaleString()} MB is required to load ` +
    `"${path.win32.basename(subject.modelPath)}". `;
  // When the holder is the model serving this conversation the tool has just
  // said it will not unload it, so "stop whatever holds that card (another
  // model or GPU process)" would send the agent chasing its own tail.
  const tail = subject.ownModelHoldsCard
    ? `${subject.freedContext ? `${subject.freedContext} ` : ''}Use ${alternative}.`
    : `Stop whatever holds that card (${subject.holdersHint}) or use ${alternative}.` +
      (subject.freedContext ? ` ${subject.freedContext}` : '');
  return new Error(`${head}${tail}`);
}
