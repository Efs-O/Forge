/** Shared injected Forge lifecycle, server, background-job, and GPU-lease dependencies; tests replace them to exercise ordering without starting external work. */
import type { ForgeConfig } from '../../config/types';
import type { MediaMusicEngineConfig, MediaVideoEngineConfig } from '../../config/mediaSchema';
import type {
  SdcppGeneratedImage,
  SdcppImageRequest,
  SdServerHandle,
} from '../imageGeneration/sdcppImageBackend';
import { assertDevicesVramAvailable } from '../imageGeneration/sdcppVramGate';
import { acquireMediaGpuLease } from '../../media/mediaGpuLease';
import type { GpuInfo } from '../../system/systemProbes';
import type { BackgroundExecutionManager } from '../BackgroundExecutionManager';
import { probeMediaDuration, type RunFfmpeg } from '../videoExtract';
import type { FfmpegTools } from '../ffmpegLocate';
import { renderMediaStill } from './mediaStill';
import {
  freedContextFor,
  freeGpusForEngine,
  type MediaGpuFreeingResult,
  type MediaModelLifecycle,
  type MediaOwnModelRef,
} from './mediaGpuFreeing';
import { modelIdentity, ownModelWantsCards } from './mediaModelIdentity';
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
  /**
   * Injectable for tests: the sd-server txt2img call the still render rides, so
   * a unit test needs no port. Absent, the still render calls the shipped one
   * through the freeing wrapper (L1-a, C8b 2026-12-18).
   */
  generateLocal?: (request: SdcppImageRequest) => Promise<SdcppGeneratedImage>;
  /** The source audio's duration, for a music default the user did not set. */
  probeDuration?: (file: string, tools: FfmpegTools) => Promise<number | undefined>;
  ffmpegTools?: FfmpegTools;
  /**
   * Queues the finished file through the existing remote notification/outbox
   * owner. Its answer is passed through to the run notes as it came — how many
   * chats got the file, and the owner's own reason when it refused — so the run
   * names the reason that actually happened instead of listing all of them.
   */
  deliverMediaFile?: (event: {
    conversationId: string;
    kind: 'video' | 'audio';
    workspacePath: string;
    previewPath?: string;
    text: string;
  }) => Promise<{ chats: number; reason?: string }>;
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
  const gate = freed ? freedContextFor(freed, engine.cuda_devices) : undefined;
  await assertDevicesVramAvailable({
    ...rest,
    deviceConfigKey: `${request.configKey}.cuda_devices`,
    cudaDevices: engine.cuda_devices,
    minFreeVramMb: engine.min_free_vram_mb,
    alternatives: [],
    holdersHint: 'another model or GPU process',
    ...(gate
      ? {
          freedContext: gate.text,
          ...(gate.ownModelHoldsCard ? { ownModelHoldsCard: true } : {}),
        }
      : {}),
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
 * Registration-time wiring for the free-on-refusal path: the lifecycle every media
 * tool shares, and the config the own-model identity resolves against. Both the
 * media tools and the image tools build their free from this, so the guards below
 * exist in one place instead of one copy per caller.
 */
export interface MediaFreeingWiring {
  lifecycle: MediaModelLifecycle;
  /** Read live per call, so a config reload changes the identity with it. */
  getConfig: () => ForgeConfig;
}

/** What one call may do to free cards, with the own-model guards already applied. */
export interface MediaCallFreeing {
  /** The lifecycle to hand `freeGpusForEngine`, with `isBusy` scoped as below. */
  lifecycle: MediaModelLifecycle;
  /** The model serving this call, resolved to its config identity. */
  ownModel?: MediaOwnModelRef;
  /** Unload every overlapping model this call may unload, once. */
  free(cards: readonly number[], signal?: AbortSignal): Promise<MediaGpuFreeingResult>;
  /**
   * Whether the model serving this call wants any of `cards`, read from the
   * config rather than from what is loaded right now — so it answers the same way
   * whether or not the model is up. This is what decides foreground versus
   * background for a media render; `false` when the call identifies no model, or
   * that model is a cloud model with no cards of its own.
   */
  overlapsOwnCards(cards: readonly number[]): boolean;
}

/**
 * The seam a tool carries so its VRAM gate can free the card once, on refusal
 * (F-22, 2026-12-14): the cards the render wants, the calling turn's context (so
 * the free can identify and spare the model serving this conversation, and scope
 * its "who is busy" answer to it), and the turn's abort signal. Absent means gate
 * only, exactly the old behaviour. The guards themselves live in
 * {@link freeingForCall}; this seam only carries what they need.
 */
type MediaCardFreeing = (
  cards: readonly number[],
  context: ToolHandlerContext | undefined,
  signal?: AbortSignal,
) => Promise<MediaGpuFreeingResult>;

/**
 * The one free-on-refusal member both image tool bags need, declared once so a
 * reader meets it in one place and neither bag grows a copy of the same seam.
 */
export interface MediaCardFreeingDeps {
  freeCardsForMedia?: MediaCardFreeing;
}

/**
 * The own-model guards, for one call, in the one place both request paths read them.
 *
 * The model this conversation is generating with comes from the call's own
 * `modelName`, and goes through `modelIdentity` — the same call the loaded side
 * makes — so a second config entry naming the same engine or the same address is
 * recognised as the same server and left loaded. There is no fallback name: every
 * production chat turn fills `modelName` (`turnToolDispatch.ts` builds the context
 * with it), and the only other production caller of these tools — a remote media
 * job (`src/media/remoteMediaJobTools.ts`) — is handed tool deps with no lifecycle
 * at all, so it never reaches this function. An unwired fallback was the half of a
 * bug (review 4d8a1722, 2026-12-14).
 *
 * `isBusy` is scoped to the conversation only **when that identity was found**
 * (BL-031). The calling chat holds a managed server for its own turn, and scoping
 * the answer is what stops the free from waiting out that hold forever; but the
 * unscoped answer is also what keeps an *unidentified* own server loaded, so
 * scoping without an identity would let a job run unload the very model serving
 * its own turn. Conservative direction first, optimisation second. A call that
 * lands on the unscoped answer never hangs on it: `waitUntilIdle` gives each model
 * one deadline (`IDLE_WAIT_MS` in `mediaGpuFreeing.ts`), after which the render
 * refuses and that model is left loaded.
 */
export function freeingForCall(
  wiring: MediaFreeingWiring,
  context?: ToolHandlerContext,
): MediaCallFreeing {
  const name = context?.modelName;
  const ownModel: MediaOwnModelRef | undefined = name
    ? { name, ...modelIdentity(wiring.getConfig(), name) }
    : undefined;
  const conversationId = context?.conversationId;
  const lifecycle =
    conversationId && ownModel
      ? {
          ...wiring.lifecycle,
          isBusy: (model: string): boolean => wiring.lifecycle.isBusy(model, conversationId),
        }
      : wiring.lifecycle;
  return {
    lifecycle,
    ...(ownModel ? { ownModel } : {}),
    free: (cards, signal) =>
      freeGpusForEngine(cards, { lifecycle, ...(ownModel ? { ownModel } : {}) }, signal),
    overlapsOwnCards: (cards) =>
      name === undefined ? false : ownModelWantsCards(wiring.getConfig(), name, cards),
  };
}

/**
 * Bridge the tool's deps onto the render runner's, so the same injected seams
 * (lease, background manager, timers, log) reach both. Built per call because
 * `exactOptionalPropertyTypes` forbids handing the runner an `undefined` it did
 * not ask for.
 */
export function renderDepsFrom(deps: MediaToolDeps, context?: ToolHandlerContext): MediaRenderDeps {
  const freeing = freeingForCall(
    {
      lifecycle: deps.lifecycle,
      getConfig: deps.getConfig,
    },
    context,
  );
  return {
    lifecycle: freeing.lifecycle,
    ...(freeing.ownModel
      ? { ownModel: { ...freeing.ownModel, wantsCards: freeing.overlapsOwnCards } }
      : {}),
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
