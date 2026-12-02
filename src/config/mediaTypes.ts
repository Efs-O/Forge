import type { z } from 'zod';
import type {
  CloudImageBackendSchema,
  ImageGenerationConfigSchema,
  SdcppImageBackendSchema,
} from './imageGenerationSchema';
import type { ImageSearchConfigSchema } from './imageSearchSchema';
import type { TopLevelVideoConfigSchema } from './videoSchema';
import type { VoiceConfigSchema } from './voiceSchema';

/**
 * The media-config types. Each is the parsed output of the Zod schema that owns
 * its block, so the schema is the only place a field is declared — the hand-
 * written interfaces these replaced had drifted from it (see the audit report).
 * `types.ts` re-exports all of them, so no importer outside `src/config` changed.
 */

/** Cloud image backend entry (`imageGenerationSchema.ts`). */
export type CloudImageBackendConfig = z.output<typeof CloudImageBackendSchema>;

/** Local stable-diffusion.cpp image backend entry (`imageGenerationSchema.ts`). */
export type SdcppImageBackendConfig = z.output<typeof SdcppImageBackendSchema>;

/**
 * One `image_generation.backends[]` entry. Exactly the two real arms of
 * `ImageBackendSchema`: the `RemovedXaiImageBackendSchema` arm exists only to
 * refuse `provider: xai` with a removal message, and its `.transform((): never)`
 * keeps it out of the parsed type — it must not reach a runtime type either.
 */
export type ImageBackendConfig = CloudImageBackendConfig | SdcppImageBackendConfig;

/** `image_generation:` — absent means the `generate_image` tool is never advertised. */
export type ImageGenerationConfig = NonNullable<z.output<typeof ImageGenerationConfigSchema>>;

/** `image_search:` block (validated by imageSearchSchema.ts). */
export type ImageSearchConfig = NonNullable<z.output<typeof ImageSearchConfigSchema>>;

/** Raw `video:` block. Defaults live in `videoTool.ts` (VIDEO_DEFAULTS). */
export type VideoConfig = NonNullable<z.output<typeof TopLevelVideoConfigSchema>>;

/** Raw `voice:` block. Engine and model size are decided (§6.1b), so only their
 *  locations are configurable — see VoiceConfigSchema for why. */
export type VoiceConfig = NonNullable<z.output<typeof VoiceConfigSchema>>;
