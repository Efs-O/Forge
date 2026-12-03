import * as fs from 'fs/promises';
import type { SdcppImageBackendConfig } from '../config/types';

/** Check required sdcpp paths before spawn; server validation handles present but incompatible files. */
function requiredConfiguredPaths(
  config: SdcppImageBackendConfig,
): ReadonlyArray<readonly [string, string]> {
  return [
    ['binary', config.binary],
    ['diffusion_model', config.diffusion_model],
    ['text_encoder', config.text_encoder],
    ['vae', config.vae],
    // Optional: text-to-image works with no vision tower. When it IS set, a typo
    // must fail here rather than at the first reference edit.
    ...(config.vision_encoder ? [['vision_encoder', config.vision_encoder] as const] : []),
  ];
}

export async function verifyConfiguredPaths(config: SdcppImageBackendConfig): Promise<void> {
  for (const [key, configuredPath] of requiredConfiguredPaths(config)) {
    try {
      await fs.access(configuredPath);
    } catch (error) {
      throw new Error(
        `image_generation.backends.${config.name}.${key}: configured path ` +
          `"${configuredPath}" is unavailable (${error instanceof Error ? error.message : String(error)}); ` +
          'correct this path in config.yaml or install the configured file.',
      );
    }
  }
}
