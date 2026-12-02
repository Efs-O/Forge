import type { z } from 'zod';
import type {
  ForgeConfigSchema,
  LlamaServerConfigSchema,
  McpServerConfigSchema,
  SearchConfigSchema,
} from './schema';
import type { GpuGateConfigSchema } from './jobsSchema';
import type { ModelConfig } from './modelTypes';

/**
 * The top-level config types. Each is the parsed output of the Zod schema that
 * owns its block, so a field is declared in exactly one place; the hand-written
 * interfaces these replaced had drifted from the schema (see the audit report
 * and the commit bodies). `loadConfig`'s value is what these types describe, so
 * they are `z.output` and not `z.input`: a `.default(...)` field is always
 * present in a parsed config. Code that builds a config before parsing (writers,
 * starters, tests) uses `z.input<…>` where it needs to.
 */

/** `llama_server:` — the defaults every llama.cpp model inherits unless it overrides. */
export type LlamaServerConfig = z.output<typeof LlamaServerConfigSchema>;

/** `search:` — the `web_search` provider and its fallback. */
export type SearchConfig = z.output<typeof SearchConfigSchema>;

/**
 * The providers a parsed `search` block can actually hold. The schema's enum
 * also accepts `brave`, but only so its superRefine can name Brave in the load
 * error a config that still asks for it gets; a parsed config never carries it.
 */
export type SearchProvider = Exclude<SearchConfig['provider'], 'brave'>;

/** `jobs.gpu_gate` (validated by jobsSchema.ts). Absent means no sampled probe. */
export type GpuGateConfig = z.output<typeof GpuGateConfigSchema>;

/** One external MCP stdio server to spawn and bridge tools from. */
export type McpServerConfig = z.output<typeof McpServerConfigSchema>;

/**
 * The whole parsed config: `config.yaml` with `~/.forge/policy.yaml` layered
 * beside it, as `ForgeConfigSchema` leaves it. Every block's own schema file
 * carries its field documentation; this type adds nothing.
 *
 * `models` is the one block restated, so it names `ModelConfig` rather than the
 * schema's own entry type: what every consumer holds is the entry after
 * `ConfigResolver` has folded its engine in, and that entry carries the engine's
 * `gpus` and `stats` — two keys `modelSchema.ts` deliberately declares `z.never()`
 * on a raw config entry. Naming the schema element here instead would put a
 * `gpus?: undefined` on every resolved model and reject the resolver's own output.
 */
export type ForgeConfig = Omit<z.output<typeof ForgeConfigSchema>, 'models'> & {
  models: ModelConfig[];
};

export type {
  CloudImageBackendConfig,
  ImageBackendConfig,
  ImageGenerationConfig,
  ImageSearchConfig,
  SdcppImageBackendConfig,
  VideoConfig,
  VoiceConfig,
} from './mediaTypes';
export type { MediaConfig } from './mediaSchema';
export type { CloudRelayConfig } from './cloudRelaySchema';
export type { EngineConfig } from './engineSchema';

/**
 * The model-definition types live in `modelTypes.ts` (the same seam the Zod
 * side has in `modelSchema.ts`) and are re-exported here, so every importer of
 * `config/types` keeps working unchanged.
 */
export type {
  DefaultsConfig,
  GroupConfig,
  ModelConfig,
  ModelProvider,
  ProfileConfig,
  SamplingConfig,
  SpawnConfig,
  SystemPromptMode,
} from './modelTypes';
