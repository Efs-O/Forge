/** Shared injected Forge lifecycle, server, background-job, and GPU-lease dependencies; tests replace them to exercise ordering without starting external work. */
import type { ForgeConfig } from '../../config/types';
import type { MediaMusicEngineConfig, MediaVideoEngineConfig } from '../../config/mediaSchema';
import type { SdServerHandle } from '../imageGeneration/sdcppImageBackend';
import { assertDevicesVramAvailable } from '../imageGeneration/sdcppVramGate';
import { acquireMediaGpuLease } from '../../media/mediaGpuLease';
import type { GpuInfo } from '../../system/systemProbes';
import type { BackgroundExecutionManager } from '../BackgroundExecutionManager';
import { probeMediaDuration, type RunFfmpeg } from '../videoExtract';
import type { FfmpegTools } from '../ffmpegLocate';
import { renderMediaStill } from './mediaStill';
import {
  REASON_OWN_CONVERSATION_MODEL,
  type MediaGpuFreeingResult,
  type MediaModelLifecycle,
} from './mediaGpuFreeing';
import type { MediaRenderDeps } from './mediaRenderRunner';
import type { ToolHandlerContext } from '../ToolRegistry';
import { defaultWorkspaceRoot } from '../../util/WorkspacePaths';

export interface MediaToolDeps {
  /** Read live per call, so a config reload changes behaviour with no re-registration. */
  getConfig: () => ForgeConfig;
  /** `<extensionPath>/resources/media`, where the shipped adapters live. */
  adaptersDir: string;
  /** Explicit workspace root; absent falls back to the open workspace folder. */
  workspaceRoot?: string;
  /** The lifecycle seam the tools drive instead of POSTing to a port. */
  lifecycle: MediaModelLifecycle;
  /** The `sd-server` handles `generate_image` dispatches through. */
  sdServers?: () => ReadonlyMap<string, SdServerHandle>;
  /** The model this conversation is generating with, when the context says it. */
  ownModelName?: string;

  /** ── Injectable seams (production uses the real owners) ───────────────── */
  acquireLease?: typeof acquireMediaGpuLease;
  /** Injectable nvidia-smi probe; production uses the shared VRAM gate's probe. */
  gpuProbe?: () => Promise<GpuInfo[]>;
  background?: BackgroundExecutionManager;
  leasePath?: string;
  leasePid?: number;
  leaseProcessStartTime?: number;
  lookupProcessStartTime?: (pid: number) => Promise<number | undefined>;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  idleWaitMs?: number;
  idlePollMs?: number;
  log?: (line: string) => void;
  renderStill?: typeof renderMediaStill;
  /** The source audio's duration, for a music default the user did not set. */
  probeDuration?: (file: string, tools: FfmpegTools) => Promise<number | undefined>;
  ffmpegTools?: FfmpegTools;
  /** Queues the finished file through the existing remote notification/outbox owner. */
  deliverMediaFile?: (event: {
    conversationId: string;
    kind: 'video' | 'audio';
    workspacePath: string;
    previewPath?: string;
    text: string;
  }) => Promise<number>;
  /**
   * Told when a staged run ends before its final stage ran, so the chat that was
   * promised a wake hears the reason instead of waiting forever (BL-033). The
   * notification owner's text path, which is what the completion notice uses.
   */
  notifyChainFailure?: (event: {
    conversationId: string;
    runId: string;
    runDir: string;
    reason: string;
  }) => Promise<void>;
}

/**
 * What the guard adds when the render already tried to free the card: what it
 * freed, and the one thing it would not free. Without these the refusal says
 * "stop whatever holds that card" for a card the tool has just explained it will
 * not touch.
 */
function freedContextFor(freed: MediaGpuFreeingResult, cudaDevices: readonly number[]): string {
  const cards = cudaDevices.join(', ');
  const parts = [
    freed.unloaded.length
      ? `This call already unloaded ${freed.unloaded.join(', ')} for GPU ${cards}, and that ` +
        'was not enough; the next turn loads them again.'
      : `Nothing was unloaded: no model this tool may unload overlaps GPU ${cards}.`,
  ];
  const own = freed.untouched.filter((entry) => entry.reason === REASON_OWN_CONVERSATION_MODEL);
  if (own.length) {
    parts.push(
      `Still on GPU ${cards}: ${own.map((entry) => `"${entry.name}"`).join(', ')} — the chat ` +
        'model serving this conversation. This tool does not unload it, because the reply this ' +
        'turn has yet to write would load it back onto that card while the render runs.',
    );
  }
  return parts.join(' ');
}

export async function assertMediaEngineVram(
  deps: MediaToolDeps,
  engine: MediaVideoEngineConfig | MediaMusicEngineConfig,
  request: {
    label: string;
    configKey: string;
    modelPath: string;
    nothingRan: string;
    alternativeMessage: string;
    /**
     * What the GPU free did immediately before this check. Pass it, and the
     * refusal answers for itself instead of sending the agent off to stop a model
     * the tool has just refused to stop.
     */
    freed?: MediaGpuFreeingResult;
  },
): Promise<void> {
  const { freed, ...rest } = request;
  await assertDevicesVramAvailable({
    ...rest,
    deviceConfigKey: `${request.configKey}.cuda_devices`,
    cudaDevices: engine.cuda_devices,
    minFreeVramMb: engine.min_free_vram_mb,
    alternatives: [],
    holdersHint: 'another model or GPU process',
    ...(freed ? { freedContext: freedContextFor(freed, engine.cuda_devices) } : {}),
    ...(deps.gpuProbe ? { probe: deps.gpuProbe } : {}),
  });
}

/** The default duration probe: one ffprobe metadata read, no media decoding, and no video-stream requirement — an audio-only source is the normal case here. The optional `run` is the test seam for the ffprobe child. */
export async function defaultProbeDuration(
  file: string,
  tools: FfmpegTools,
  run?: RunFfmpeg,
): Promise<number | undefined> {
  return probeMediaDuration(tools, file, run);
}

/**
 * The workspace root a run folder lands under: the injected one in a test,
 * otherwise the open workspace folder, which is what every path tool and the
 * media setup check fall back to.
 */

export function toolWorkspaceRoot(deps: MediaToolDeps): string {
  const root = deps.workspaceRoot ?? defaultWorkspaceRoot() ?? '';
  if (!root) {
    throw new Error(
      'media: no workspace folder is open, so a run folder cannot be created. ' +
        'Open a workspace, or point media.output_dir at an absolute folder.',
    );
  }
  return root;
}

/**
 * Bridge the tool's deps onto the render runner's, so the same injected seams
 * (lease, background manager, timers, log) reach both. Built per call because
 * `exactOptionalPropertyTypes` forbids handing the runner an `undefined` it did
 * not ask for.
 */
export function renderDepsFrom(deps: MediaToolDeps, context?: ToolHandlerContext): MediaRenderDeps {
  // The calling chat holds a managed server for its own turn, and the freeing
  // path must not read that hold as somebody else's work when it asks who is
  // busy — otherwise a Strata chat cannot render on its own cards (BL-031).
  const conversationId = context?.conversationId;
  return {
    lifecycle: conversationId
      ? {
          ...deps.lifecycle,
          isBusy: (name: string) => deps.lifecycle.isBusy(name, conversationId),
        }
      : deps.lifecycle,
    ...(context?.modelName
      ? { ownModelName: context.modelName }
      : { ...(deps.ownModelName ? { ownModelName: deps.ownModelName } : {}) }),
    ...(deps.acquireLease ? { acquireLease: deps.acquireLease } : {}),
    ...(deps.background ? { background: deps.background } : {}),
    ...(deps.leasePath ? { leasePath: deps.leasePath } : {}),
    ...(deps.leasePid ? { leasePid: deps.leasePid } : {}),
    ...(deps.leaseProcessStartTime ? { leaseProcessStartTime: deps.leaseProcessStartTime } : {}),
    ...(deps.lookupProcessStartTime ? { lookupProcessStartTime: deps.lookupProcessStartTime } : {}),
    ...(deps.wait ? { wait: deps.wait } : {}),
    ...(deps.idleWaitMs ? { idleWaitMs: deps.idleWaitMs } : {}),
    ...(deps.idlePollMs ? { idlePollMs: deps.idlePollMs } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.notifyChainFailure ? { notifyChainFailure: deps.notifyChainFailure } : {}),
  };
}
