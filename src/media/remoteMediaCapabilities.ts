/**
 * What the desktop advertises to a laptop (docs/plans/LAPTOP_REMOTE_MEDIA_PLAN.md).
 *
 * Split from `remoteMediaJobs.ts` by the 500-line gate and by the concern: this
 * file answers "what do you have, what will you render, and why not the rest",
 * and reads nothing but the config and the tool definitions the job runner
 * would build. The laptop's `Check connection` line is built from this payload.
 */
import * as path from 'path';
import type { ForgeConfig, ImageBackendConfig } from '../config/types';
import { backendCostTag } from '../tools/imageGeneration/generateImageToolFormat';
import {
  SDCPP_SIZES,
  SDCPP_SIZE_NAMES,
  type SdcppSizeName,
} from '../tools/imageGeneration/sdcppImageBackend';
import type { RegisteredTool } from '../tools/ToolRegistry';
import type { RemoteMediaCapabilities, RemoteMediaTool } from './remoteMediaContract';

/** True when a local backend's configured paths are relative: with the job
 *  folder as the workspace root they would resolve inside it, so the backend
 *  cannot be served and the laptop is told so instead of failing mid-render. */
function hasRelativePaths(backend: ImageBackendConfig): boolean {
  if (backend.provider !== 'sdcpp') return false;
  return [backend.binary, backend.diffusion_model, backend.text_encoder, backend.vae].some(
    (value) => !path.isAbsolute(value) && !/^[a-zA-Z]:[\\/]/u.test(value),
  );
}

function sizeListing(backend: ImageBackendConfig): string[] | undefined {
  if (backend.provider !== 'sdcpp') return undefined;
  const sizes = backend.sizes ?? SDCPP_SIZES;
  return SDCPP_SIZE_NAMES.map(
    (name: SdcppSizeName) => `${name} ${sizes[name].width}x${sizes[name].height}`,
  );
}

type Refusal = { name: string; reason: string };

/** Every configured image backend the desktop will serve, and why each one it
 *  will not is being left out: not listed for the relay, or paths that would
 *  resolve inside the job folder. */
function serveImageBackends(
  image: ForgeConfig['image_generation'],
  listed: Set<string>,
): {
  backends: NonNullable<RemoteMediaCapabilities['image']>['backends'];
  refused: Refusal[];
} {
  const backends: NonNullable<RemoteMediaCapabilities['image']>['backends'] = [];
  const refused: Refusal[] = [];
  for (const backend of image?.backends ?? []) {
    if (!listed.has(backend.name)) {
      refused.push({
        name: backend.name,
        reason: 'not listed in cloud_relay.media.image_backends',
      });
      continue;
    }
    if (hasRelativePaths(backend)) {
      refused.push({
        name: backend.name,
        reason: 'its configured paths are relative, so they would resolve inside the job folder',
      });
      continue;
    }
    const sizes = sizeListing(backend);
    backends.push({
      name: backend.name,
      paid: backend.provider !== 'sdcpp',
      confirm_each: backend.confirm_each,
      cost: backendCostTag(backend),
      reference_images: backend.provider === 'sdcpp' && backend.vision_encoder !== undefined,
      ...(sizes ? { sizes } : {}),
    });
  }
  return { backends, refused };
}

/** Whether the desktop will serve `upscale_image`: the relay must allow it and an
 *  upscale must be configured. A configured upscale the relay turned off is worth
 *  naming, because the laptop otherwise cannot tell "not set up" from "not
 *  allowed". */
function upscaleDecision(
  media: NonNullable<ForgeConfig['cloud_relay']>['media'],
  image: ForgeConfig['image_generation'],
): { upscale: boolean; refusal?: Refusal } {
  const upscaleConfigured = image?.upscale !== undefined;
  const upscale = media?.upscale === true && upscaleConfigured;
  if (upscaleConfigured && !upscale)
    return {
      upscale,
      refusal: { name: 'upscale_image', reason: 'cloud_relay.media.upscale is false' },
    };
  return { upscale };
}

/** The engines this desktop has but does not serve yet, each with the tool it
 *  would need. */
function unsupportedEngines(config: ForgeConfig): Refusal[] {
  return [
    ...(config.media?.video?.engines ?? []).map((engine) => ({
      name: engine.id,
      reason: 'generate_video is not served yet',
    })),
    ...(config.media?.music?.engines ?? []).map((engine) => ({
      name: engine.id,
      reason: 'generate_music is not served yet',
    })),
  ];
}

/** The definitions the laptop receives: the job runner's own instances, and only
 *  a definition that really carries this tool's name — the schema for
 *  `generate_image` must be `generate_image`'s own. */
function advertisedTools(
  served: RemoteMediaTool[],
  instances: (root: string) => Partial<Record<RemoteMediaTool, RegisteredTool>>,
): RemoteMediaCapabilities['tools'] {
  const built = instances('');
  return served.flatMap((tool) => {
    const definition = built[tool]?.definition;
    if (!definition || definition.function.name !== tool) return [];
    return [{ ...definition, function: { ...definition.function, name: tool } }];
  });
}

/**
 * The capabilities payload.
 *
 * `tools[]` carries the job-scoped instances' own definitions, so the argument
 * schema has one owner (the desktop tool) and a desktop upgrade reaches the
 * laptop with no laptop edit. `instances` is the job runner's own builder, so
 * what is advertised is exactly what would run.
 */
export function buildCapabilities(
  config: ForgeConfig,
  instances: (root: string) => Partial<Record<RemoteMediaTool, RegisteredTool>>,
): RemoteMediaCapabilities {
  const relay = config.cloud_relay;
  const media = relay?.media;
  const image = config.image_generation;
  const listed = new Set(media?.image_backends ?? []);
  const servedBackends = serveImageBackends(image, listed);
  const upscaleState = upscaleDecision(media, image);
  const served: RemoteMediaTool[] = [];
  if (servedBackends.backends.length) served.push('generate_image');
  if (upscaleState.upscale) served.push('upscale_image');
  const refused = [
    ...servedBackends.refused,
    ...(upscaleState.refusal ? [upscaleState.refusal] : []),
    ...unsupportedEngines(config),
  ];
  return {
    tools: advertisedTools(served, instances),
    ...(servedBackends.backends.length
      ? {
          image: {
            ...(image?.default ? { default: image.default } : {}),
            backends: servedBackends.backends,
          },
        }
      : {}),
    upscale: upscaleState.upscale,
    refused,
    max_body_bytes: (relay?.max_body_mb ?? 32) * 1024 * 1024,
  };
}
