import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig, ImageBackendConfig, ImageGenerationConfig } from '../../config/types';
import type { UserNotificationService } from '../../sidebar/UserNotificationService';
import { resolveRealWorkspacePath } from '../../util/WorkspacePaths';
import type { FfmpegTools } from '../ffmpegLocate';
import type { RunFfmpeg } from './sdcppReferenceInput';
import { GENERATED_IMAGE_PREFIX } from '../toolResultView';
import { noRemoteChatDeliveryText } from '../noRemoteChatText';
import { toolErrorText } from '../toolErrorText';
import type { RegisteredTool, ToolHandlerContext } from '../ToolRegistry';
import { displayPath } from '../displayPath';
import { MAX_IMAGE_VARIATIONS } from '../../config/imageGenerationSchema';
import { generateCloudImage, type GeneratedImage } from './cloudImageBackend';
import {
  backendCostTag,
  distinctSeeds,
  describeWithBackends,
  localSeedDescription,
  pickBackend,
  targetPath,
} from './generateImageToolFormat';
import {
  outputCollidesWithReference,
  prepareLocalReferences,
  renderLocalVariation,
  resolveOutputForCollision,
  type LocalRenderDeps,
} from './generateImageToolLocal';
import {
  generateSdcppImage,
  type SdcppGeneratedImage,
  type SdcppImageRequest,
  type SdServerHandle,
} from './sdcppImageBackend';
import type { MediaCardFreeingDeps } from '../media/mediaToolDeps';
import { runSdcppImageJob, type SdcppJobResult } from './sdcppJobPoll';

const MAX_PROMPT_CHARS = 10_000;
const CAPTION_PROMPT_CHARS = 200;

/**
 * The part of an `sd-server` owner this tool needs, as a contract: the render
 * handle the image backend drives, plus the cold-start approval notice. Named
 * so a test fake can be typed without a cast — the class's private fields are
 * nominal, and an object literal can never satisfy them.
 */
export type SdServerImageOwner = SdServerHandle & {
  startApproval(): { detail: string } | undefined;
};

export interface GenerateImageDeps extends MediaCardFreeingDeps {
  getConfig: () => ForgeConfig;
  secrets: vscode.SecretStorage | undefined;
  notifications: UserNotificationService;
  /** Job-scoped root for a remote media job: the saved file and the reference
   *  paths resolve inside it instead of the open workspace. Absent keeps the
   *  ordinary behaviour (the first workspace folder), so nothing else changes. */
  workspaceRoot?: string;
  /** The window's live `sd-server` owners, by backend name. Absent = no local backend wired. */
  sdServers?: () => ReadonlyMap<string, SdServerImageOwner>;
  /** Injectable for tests. */
  generate?: typeof generateCloudImage;
  /** Injectable for tests. */
  generateLocal?: (request: SdcppImageRequest) => Promise<SdcppGeneratedImage>;
  /** Injectable for tests: the async reference-editing job path. */
  generateJob?: (request: Parameters<typeof runSdcppImageJob>[0]) => Promise<SdcppJobResult>;
  /** Injectable for tests: proves nothing was spawned for a refused reference. */
  onReferenceSpawn?: (argv: string[]) => void;
  /** Injectable for tests: a located ffmpeg pair, so a unit test never spawns ffmpeg. */
  ffmpegTools?: FfmpegTools;
  /** Injectable for tests: the ffmpeg/ffprobe spawn itself. */
  runReference?: RunFfmpeg;
  /** Injectable for tests; production opens the saved file beside the chat. */
  reveal?: (filePath: string) => Promise<void>;
  now?: () => Date;
  /** Injectable: the real seed is random, so a rerender is not a byte copy. */
  seed?: () => number;
}

export function makeGenerateImageTool(deps: GenerateImageDeps): RegisteredTool {
  const imageConfig = (): ImageGenerationConfig | undefined => deps.getConfig().image_generation;
  const tool: RegisteredTool = {
    // Canonical literal: scripts/tool-audit-catalog.mjs extracts it statically,
    // so it stays inline and free of computed strings.
    definition: {
      type: 'function',
      function: {
        name: 'generate_image',
        description:
          'Generate an image from a text prompt with a configured image model and save it into the workspace. Cloud backends ask for approval and bill per image; local backends are free. Write one good prompt rather than retrying variations. The image is opened in the editor and sent to the remote chat watching this turn, if any. It is NOT added to your context: call view_image on the saved path if you need to look at it. For text-heavy graphics with exact layout (posters, cards, invites, diagrams), use render_html_to_image instead — diffusion models garble text.',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description:
                'What to draw: subject, style, composition, lighting. At most 10000 characters.',
            },
            backend: {
              type: 'string',
              description: 'Configured image backend to use. Omit for the default.',
            },
            path: {
              type: 'string',
              description:
                'Where to save, relative to the workspace root (the first workspace folder, which may not be the project you are working in). The extension is set from the returned format. Omit to save under the configured output folder.',
            },
            size: {
              type: 'string',
              // Inlined literally: scripts/tool-audit-catalog.mjs extracts this
              // definition statically and cannot evaluate a spread. The
              // GenerateImageTool test asserts it equals SDCPP_SIZE_NAMES.
              enum: ['square', 'portrait', 'landscape'],
              description:
                'Local backends only: pixel size depends on the backend; the result reports it. Cloud backends ignore it.',
            },
            seed: {
              type: 'integer',
              minimum: 0,
              maximum: 2_147_483_647,
              description:
                'Optional seed for a reproducible local render. Count 2 uses this seed and the next integer. Cloud backends ignore it.',
            },
            reference_paths: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Local backends that accept reference images only; the result or the error says when a backend does not. 1-4 image paths to condition the render on — an edit, a style, or a character to keep. Out-of-workspace paths are accepted (where phone uploads live). Each is downscaled to the configured long-edge cap; the result says so. For an edit, describe the change to the first image and name what should carry over and what should stay.',
            },
            count: {
              type: 'integer',
              minimum: 1,
              maximum: 2,
              description: `Variations from one prompt, 1-${MAX_IMAGE_VARIATIONS}. Each gets its own reported seed and its own file (-1/-2), and costs a full render.`,
            },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
      },
    },
    permission: 'fetch',
    additionalPermissions: ['write'],
    // Paths are only known once the provider says which format it returned,
    // so the handler snapshots through `beforeMutate` instead.
    mutation: {
      paths: (args) => (typeof args['path'] === 'string' ? [args['path']] : []),
      showDiff: false,
    },
    advertise: () => imageConfig() !== undefined,
    describe: () => describeWithBackends(tool.definition, imageConfig()),
    approval: (args) => {
      const config = imageConfig();
      const backend = config ? pickBackend(config, args['backend']) : undefined;
      if (!backend) return undefined;
      const prompt = typeof args['prompt'] === 'string' ? args['prompt'] : '';
      const detail = `${backend.name} (${backendCostTag(backend)})`;
      // A cold local backend needs one more thing from the user: the server is
      // about to occupy a GPU. `startApproval()` says so only when a spawn is
      // actually needed, so a warm server asks nothing extra.
      const starting =
        backend.provider === 'sdcpp'
          ? deps.sdServers?.().get(backend.name)?.startApproval()
          : undefined;
      const dangerous = backend.confirm_each || starting !== undefined;
      return {
        // `confirm_on_start` must actually ask: with `confirm_each: false` the
        // start notice alone sat in a detail no prompt showed.
        dangerous,
        // `confirm_each` is the owner's standing "ask me every render" switch, and
        // a billed one costs a real API call. Clanker answers a `dangerous` gate
        // itself, so this needs its own stop. Cold-start confirmation alone (a
        // warm GPU costs nothing) stays auto-approved in Clanker.
        ...(backend.confirm_each ? { clankerStop: true } : {}),
        // With neither switch on, the text only labels a card some other rule opens.
        cardTextOnly: !dangerous,
        detail:
          `${detail}${starting ? `\n${starting.detail}` : ''}` +
          `${backend.provider !== 'sdcpp' && backend.confirm_each ? ' — billed per image' : ''}\n\n${prompt.slice(0, 600)}`,
      };
    },
    handler: (args, context) => runGenerateImage(deps, imageConfig(), args, context),
  };
  return tool;
}

async function runGenerateImage(
  deps: GenerateImageDeps,
  config: ImageGenerationConfig | undefined,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  if (!config) {
    throw new Error('generate_image: no image_generation block in config.yaml.');
  }
  const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
  if (!prompt) throw new Error('generate_image: prompt must be a non-empty string.');
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(
      `generate_image: prompt is ${prompt.length} characters; the limit is ${MAX_PROMPT_CHARS}.`,
    );
  }
  const backend = pickBackend(config, args['backend']);
  if (!backend) {
    const names = config.backends.map((entry) => entry.name).join(', ');
    throw new Error(
      `generate_image: unknown backend "${String(args['backend'])}". Configured: ${names}.`,
    );
  }
  const alternatives = config.backends
    .filter((entry) => entry.name !== backend.name)
    .map((entry) => entry.name);
  const sizeRequested = typeof args['size'] === 'string' && args['size'].trim() !== '';
  const count = parseCount(args['count']);
  const now = (deps.now ?? (() => new Date()))();

  if (backend.provider === 'sdcpp') {
    return runLocalVariations(deps, {
      config,
      backend,
      prompt,
      args,
      alternatives,
      count,
      now,
      context,
    });
  }

  const image = await (deps.generate ?? generateCloudImage)({
    backend,
    prompt,
    secrets: deps.secrets,
    ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
  });

  const paid = ` (paid ${backend.provider} API)`;
  const target = targetPath(config, args['path'], prompt, image, now);
  const saved = await saveImage(
    deps,
    backend,
    target,
    image.bytes,
    context,
    captionFor(backend, prompt, paid),
  );
  const lines = [
    `${GENERATED_IMAGE_PREFIX}${saved.display} (${image.mime}, ${image.bytes.length.toLocaleString()} bytes) with backend ${backend.name}.`,
    saved.deliveryLine,
    `This was a paid ${backend.provider} API call, billed per image.`,
  ];
  if (sizeRequested) {
    lines.push('The size argument applies to local backends only, so this backend ignored it.');
  }
  if (args['seed'] !== undefined) {
    lines.push('The seed argument applies to local backends only, so this backend ignored it.');
  }
  if (image.revisedPrompt) lines.push(`The provider rewrote the prompt as: ${image.revisedPrompt}`);
  lines.push('To inspect it, call view_image on that path.');
  return lines.join('\n');
}

function captionFor(
  backend: ImageBackendConfig,
  prompt: string,
  paid = backend.provider === 'sdcpp' ? '' : ` (paid ${backend.provider} API)`,
): string {
  // A cloud render may run with no prompt (`confirm_each: false`), so the
  // caption and the result are where the user learns it was billed.
  return `🖼 ${backend.name}${paid}: ${prompt.slice(0, CAPTION_PROMPT_CHARS)}${prompt.length > CAPTION_PROMPT_CHARS ? '…' : ''}`;
}

/** `count` validated, not clamped: a silent clamp renders a different number of images than the caller asked for. */
function parseCount(requested: unknown): number {
  if (requested === undefined || requested === null) return 1;
  const value = typeof requested === 'number' ? requested : Number(String(requested).trim());
  if (!Number.isInteger(value) || value < 1 || value > MAX_IMAGE_VARIATIONS) {
    throw new Error(
      `generate_image: count must be an integer from 1 to ${MAX_IMAGE_VARIATIONS}; got ` +
        `${String(requested)}. Each variation is a full render, so ask for at most ` +
        `${MAX_IMAGE_VARIATIONS}.`,
    );
  }
  return value;
}

interface SavedImage {
  absolute: string;
  display: string;
  deliveryLine: string;
}

/**
 * Write one image and queue it for the watching chats, with the shipped
 * delivery rule: a `confirm_each` backend sends unbudgeted, anything else goes
 * through the per-turn file budget.
 */
async function saveImage(
  deps: GenerateImageDeps,
  backend: ImageBackendConfig,
  target: string,
  bytes: Buffer,
  context: ToolHandlerContext | undefined,
  caption: string,
): Promise<SavedImage> {
  const absolute = await resolveRealWorkspacePath(target, deps.workspaceRoot, {
    allowMissing: true,
  });
  context?.beforeMutate([absolute]);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, bytes);
  // Showing the saved file in the file manager is decoration: the write, the
  // delivery and the tool result have all happened by here.
  await (deps.reveal ?? revealBeside)(absolute).catch(() => undefined);
  const deliveryEvent = {
    ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
    text: caption,
    imagePath: absolute,
  };
  const delivery =
    backend.confirm_each === true
      ? {
          kind: 'queued' as const,
          chats: await deps.notifications.deliverImageUnbudgeted('confirm_each', deliveryEvent),
        }
      : await deps.notifications.deliverFile(deliveryEvent);
  return {
    absolute,
    display: displayPath(absolute),
    // "Queued", not "Sent": deliverImage returns the number of chats the send
    // was queued for on the turn's tail. The send runs later and can still
    // fail, so claiming it was sent overclaims — the same reason send_file and
    // render_html_to_image say Queued.
    deliveryLine:
      delivery.kind === 'refused'
        ? `Saved to ${displayPath(absolute)}, not sent: per-turn file limit (${delivery.reason})`
        : delivery.chats > 0
          ? `Queued for ${delivery.chats} remote chat(s).`
          : noRemoteChatDeliveryText('the image', displayPath(absolute)),
  };
}

/** One local render: the backend to render on, the request it renders, and the
 *  count and timestamp the saved names are built from. */
interface GenerateLocalVariationsRequest {
  config: ImageGenerationConfig;
  backend: Extract<ImageBackendConfig, { provider: 'sdcpp' }>;
  prompt: string;
  args: Record<string, unknown>;
  alternatives: readonly string[];
  count: number;
  now: Date;
  context: ToolHandlerContext | undefined;
}

type SavedLocalVariation = SavedImage & {
  seed: number;
  width: number;
  height: number;
  mime: string;
  bytes: number;
  mode: string;
  seconds: number;
};

function buildLocalRenderDeps(
  deps: GenerateImageDeps,
  context: ToolHandlerContext | undefined,
): LocalRenderDeps {
  const free = deps.freeCardsForMedia;
  // F-22: `renderLocalVariation` builds the request field by field, so the
  // freeing seam rides on the request through this wrapper instead of a change
  // to the builder. An injected `generateLocal`/`generateJob` receives the same
  // request shape, freeing included. L1-b (D2, 2026-12-18): the job path rides
  // the same wrapper — it used to skip the free entirely, so a reference edit
  // refused a card the free would have cleared, and its refusal carried no
  // freed-context tail.
  const withFreeing = <T extends { backend: { cuda_device: number } }>(request: T) =>
    free
      ? {
          ...request,
          freeing: {
            cards: [request.backend.cuda_device],
            free: () => free([request.backend.cuda_device], context, context?.abortSignal),
            ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
          },
        }
      : request;
  return {
    generateLocal: (request) => (deps.generateLocal ?? generateSdcppImage)(withFreeing(request)),
    generateJob: (request) => (deps.generateJob ?? runSdcppImageJob)(withFreeing(request)),
    ...(deps.onReferenceSpawn ? { onReferenceSpawn: deps.onReferenceSpawn } : {}),
    ...(deps.ffmpegTools ? { ffmpegTools: deps.ffmpegTools } : {}),
    ...(deps.runReference ? { runReference: deps.runReference } : {}),
    ffmpegPath: deps.getConfig().video?.ffmpeg_path ?? '',
  };
}

async function assertNoReferenceCollision(
  config: Parameters<typeof targetPath>[0],
  args: Record<string, unknown>,
  prompt: string,
  now: Date,
  count: number,
  references: Awaited<ReturnType<typeof prepareLocalReferences>>,
  workspaceRoot: string | undefined,
): Promise<void> {
  // Data-loss guard (A22): an edit must never write over the picture it reads.
  // The real extension is only known after the render, so the comparison runs on
  // the extension-stripped stem, here, before the first render. Both sides are
  // made absolute first: `targetPath` answers workspace-relative while the
  // references are absolute, and comparing the two spellings directly would miss
  // the ordinary case of `path: "sketch.png"` against an absolute reference.
  if (!references) return;
  for (let index = 0; index < count; index += 1) {
    const probe = targetPath(
      config,
      args['path'],
      prompt,
      PNG_PROBE,
      now,
      count > 1 ? index : undefined,
    );
    // Resolve the output exactly as `saveImage` will (realpath-aware), so a
    // junction inside the workspace cannot slip a write onto a reference.
    const realOutput = await resolveOutputForCollision(probe, workspaceRoot);
    if (!realOutput) continue;
    const collision = outputCollidesWithReference(realOutput, references.absolutePaths);
    if (collision) {
      throw new Error(
        `generate_image: the output "${realOutput}" is the reference image "${collision}". An edit ` +
          'cannot overwrite its own source — choose a different `path`, or leave it out.',
      );
    }
  }
}

function formatLocalVariationsResult(
  backendName: string,
  saved: readonly SavedLocalVariation[],
  seedChoice: ReturnType<typeof distinctSeeds>,
  references: Awaited<ReturnType<typeof prepareLocalReferences>>,
  partialNote: string | undefined,
): string {
  const lines = saved.map((entry) =>
    [
      `${GENERATED_IMAGE_PREFIX}${entry.display} (${entry.mime}, ${entry.bytes.toLocaleString()} bytes) ` +
        `with backend ${backendName}.`,
      entry.deliveryLine,
      `Rendered locally at ${entry.width}x${entry.height} in ${entry.seconds} s.`,
      localSeedDescription(entry.seed, seedChoice.source),
    ].join('\n'),
  );
  lines.push(
    `Rendered locally through ${saved[0]?.mode ?? 'txt2img'}` +
      `${references ? ` with ${references.prepared.length} reference image(s)` : ''}.`,
  );
  for (const note of references?.notes ?? []) lines.push(note);
  if (partialNote) lines.push(partialNote);
  lines.push('To inspect it, call view_image on that path.');
  return lines.join('\n');
}

/**
 * Provider dispatch for the `sdcpp` half: references, then one render per
 * variation, then save. No fallback: a local refusal is an error.
 */
async function runLocalVariations(
  deps: GenerateImageDeps,
  {
    config,
    backend,
    prompt,
    args,
    alternatives,
    count,
    now,
    context,
  }: GenerateLocalVariationsRequest,
): Promise<string> {
  const server = deps.sdServers?.().get(backend.name);
  if (!server) {
    throw new Error(
      `generate_image: this Forge window built no sd-server for image_generation.backends.` +
        `${backend.name}, so nothing was rendered. ` +
        (process.platform === 'win32'
          ? 'Reload the window after adding the backend, or use '
          : 'sdcpp backends need Windows or Linux, so remove this backend here, or use ') +
        `${alternatives.length ? `backend ${alternatives.join(' or ')}` : 'a cloud image backend'}.`,
    );
  }
  const localDeps = buildLocalRenderDeps(deps, context);
  // References are read and downscaled BEFORE any GPU work, so a bad path, an
  // unsupported format, or a missing ffmpeg costs no render.
  const references = await prepareLocalReferences(
    backend,
    Array.isArray(args['reference_paths']) ? args['reference_paths'] : [],
    {
      ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
      deps: localDeps,
      alternatives,
      ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
    },
  );
  await assertNoReferenceCollision(
    config,
    args,
    prompt,
    now,
    count,
    references,
    deps.workspaceRoot,
  );

  const seedChoice = distinctSeeds(count, args['seed'], backend.defaults.seed, deps.seed);
  const saved: SavedLocalVariation[] = [];
  let partialNote: string | undefined;
  for (let index = 0; index < count; index += 1) {
    let image;
    // The agent cannot time a render itself (one tool call), so the result says.
    const startedAt = Date.now();
    try {
      image = await renderLocalVariation({
        backend,
        server,
        prompt,
        size: args['size'],
        seed: seedChoice.seeds[index],
        alternatives,
        ...(references ? { references } : {}),
        deps: localDeps,
        ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
      });
    } catch (error) {
      if (saved.length === 0) throw error;
      // A25: an earlier variation is already on disk. Name what was saved and
      // say plainly that the rest was not produced. `toolErrorText`, not
      // `error.message`: a ZodError from parsing the server's answer carries its
      // issues as a JSON array, and dumping that here is the same lie the
      // dispatch-level refusal used to tell.
      const reason = toolErrorText('generate_image', error, args).replace(/^Error:\s*/u, '');
      partialNote = `Variation ${index + 1} of ${count} was not produced: ${reason}`;
      break;
    }
    const target = targetPath(
      config,
      args['path'],
      prompt,
      image,
      now,
      count > 1 ? index : undefined,
    );
    const entry = await saveImage(
      deps,
      backend,
      target,
      image.bytes,
      context,
      captionFor(backend, prompt, ''),
    );
    saved.push({
      ...entry,
      seed: image.seed,
      width: image.width,
      height: image.height,
      mime: image.mime,
      bytes: image.bytes.length,
      mode: image.mode,
      seconds: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  return formatLocalVariationsResult(backend.name, saved, seedChoice, references, partialNote);
}

/** A placeholder for the naming rules before the real format is known. */
const PNG_PROBE: GeneratedImage = { bytes: Buffer.alloc(0), mime: 'image/png' };

/**
 * Naming and description helpers moved to `generateImageToolFormat.ts` (one
 * implementation per concern) and re-exported here so existing importers and
 * tests keep working unchanged.
 */
export { backendCostTag, pickBackend, targetPath } from './generateImageToolFormat';

async function revealBeside(filePath: string): Promise<void> {
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(filePath), {
    preview: true,
    preserveFocus: true,
    viewColumn: vscode.ViewColumn.Beside,
  });
}
