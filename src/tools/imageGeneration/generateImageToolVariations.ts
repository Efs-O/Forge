import type { GeneratedImage } from './cloudImageBackend';
import {
  type LocalRenderDeps,
  outputCollidesWithReference,
  prepareLocalReferences,
  resolveOutputForCollision,
} from './generateImageToolLocal';
import { distinctSeeds, localSeedDescription, targetPath } from './generateImageToolFormat';
import { generateSdcppImage } from './sdcppImageBackend';
import { runSdcppImageJob } from './sdcppJobPoll';
import { GENERATED_IMAGE_PREFIX } from '../toolResultView';
import type { ToolHandlerContext } from '../ToolRegistry';
import type { GenerateImageDeps, SavedLocalVariation } from './generateImageTool';

/**
 * The support steps of the local (`sdcpp`) image pipeline: building the render
 * dependency wrapper, the data-loss collision guard, and the result formatter.
 * They live here so `runLocalVariations` in `generateImageTool.ts` reads as a
 * dispatch loop; every export stays reachable from that original path.
 */

/** A placeholder for the naming rules before the real format is known. */
const PNG_PROBE: GeneratedImage = { bytes: Buffer.alloc(0), mime: 'image/png' };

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

export { assertNoReferenceCollision, buildLocalRenderDeps, formatLocalVariationsResult };
