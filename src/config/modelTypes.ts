/**
 * The config types describing one entry under `models:` / `groups:` /
 * `profiles:` — the model-definition seam, the same one the Zod side keeps in
 * `modelSchema.ts`. Each is now the parsed output of the schema that owns it, so
 * a field is declared in exactly one place; they stay in this file only to keep
 * `types.ts` under the 500-line lint stop. `types.ts` re-exports all of them, so
 * nothing imports this file directly.
 */
import type { z } from 'zod';
import type {
  GroupSchema,
  ProviderSchema,
  SamplingSchema,
  SpawnSchema,
  SystemPromptModeSchema,
} from './schemaShared';
import type { DefaultsSchema, ModelConfigSchema, ProfileSchema } from './modelSchema';

/** Sampling parameter overrides shared by models, profiles, and defaults. */
export type SamplingConfig = z.output<typeof SamplingSchema>;

/** Spawn-time facts for a llama.cpp model — fed to LlamaServerArgs. */
export type SpawnConfig = z.output<typeof SpawnSchema>;

/**
 * How a `system_prompt` combines with Forge's own template.
 * - `append` (default): template first, then the prompt beneath it.
 * - `replace`: send only the prompt; the template is not rendered. For models
 *   that must not be told they are Forge — e.g. a personal-recall fine-tune
 *   that would otherwise answer as a codebase assistant.
 */
export type SystemPromptMode = z.output<typeof SystemPromptModeSchema>;

/** Runtime provider for a model or group entry. */
export type ModelProvider = z.output<typeof ProviderSchema>;

/**
 * A named bundle of shared config ("board") that models opt into via
 * `group`/`groups`. Purely additive — precedence is
 * `defaults < group(s) < model fields < profile` (ConfigResolver owns the
 * merge). See docs/plans/CONFIG_OVERHAUL_PLAN.md §2.1.
 */
export type GroupConfig = z.output<typeof GroupSchema>;

/** Request-time role preset applied to a base model per request. */
export type ProfileConfig = z.output<typeof ProfileSchema>;

/** Shared request-time defaults applied beneath base facts and profiles (F6). */
export type DefaultsConfig = NonNullable<z.output<typeof DefaultsSchema>>;

/**
 * One `models:` entry, as `ModelConfigSchema` leaves it, plus the two fields the
 * load-time resolver writes onto it. They are an intersection rather than part of
 * the schema because `modelSchema.ts` declares both `z.never()`: which cards a
 * server occupies and which stats reader it has are facts about how it is
 * STARTED, and the start command lives on the engine in `~/.forge/policy.yaml`,
 * so a `config.yaml` entry naming them is a schema error. The resolver then
 * copies the engine's copy onto the entry (`ConfigResolver.applyEngine`,
 * `out.gpus = engine.gpus` / `out.stats = engine.stats`), which is the only
 * thing that ever puts a value here. Read them through the resolver, not from a
 * raw config entry.
 *
 * `Omit` first because the schema half types both keys as `undefined`, and an
 * intersection would narrow them to `never`. `| undefined` is spelled out so a
 * parsed entry, whose keys are present-but-absent, still satisfies the type under
 * `exactOptionalPropertyTypes`. Same reason `RemoteStartEntryShape` does.
 */
export type ModelConfig = Omit<z.output<typeof ModelConfigSchema>, 'gpus' | 'stats'> & {
  /**
   * Which GPUs this model's server occupies (CUDA device indexes as the engine
   * numbers them). Undefined = the engine said nothing, so this model overlaps
   * EVERY other managed server — the behaviour before the field existed.
   * Consumed by `poolAcquisition.gpusOverlap` via `ExternalModelServers.gpusOf`.
   */
  gpus?: number[] | undefined;
  /** Stats reader selected on the model's policy.yaml engine. */
  stats?: 'llama' | 'strata' | undefined;
};
