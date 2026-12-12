import type { ModelSuggestion } from '../backend/ModelHeuristics';
import { AgentBusConfigSchema } from './agentBusSchema';
import { PermissionsSchema } from './permissionsSchema';
import { RemoteConfigSchema } from './remoteSchema';
import type { ForgeConfig } from './types';

export interface StarterLlamaCppModel {
  ggufPath: string;
  modelName: string;
  suggestion: ModelSuggestion;
}

// Actions remain behind the confirmation gate. Trust switches default off and
// setup asks about them; existing configs with absent keys remain unchanged.
// Delegation, new chats and steering default on: a hand-off needs a lane chat,
// and a CI hold has to be able to stop the running turn, which a plain send
// cannot do. New installs decline unanswered approval cards after 10 minutes;
// existing configs without the key wait indefinitely, and deleting it restores
// that behavior.
const APPROVAL_TIMEOUT_MINUTES_FOR_NEW_INSTALLS = 10;
// Parsed through its own schema, the same way `agent_bus` and `remote` below are:
// `permissions` is a schema block whose sub-fields carry defaults, so the literal
// states only the switches this file chooses and the schema fills the rest. The
// starter config is run through `ForgeConfigSchema` before it is written, so those
// defaults were always part of what landed on disk; spelling them here only makes
// the value this constant holds match what `ForgeConfig['permissions']` promises.
const DEFAULT_PERMISSIONS: NonNullable<ForgeConfig['permissions']> =
  PermissionsSchema.unwrap().parse({
    approval_timeout_minutes: APPROVAL_TIMEOUT_MINUTES_FOR_NEW_INSTALLS,
    fs: { read: true, write: true, delete: false },
    net: { search: false, fetch: true },
    exec: { headless: true },
    git: { read: true, write: false },
    agents: { delegate: true },
    chats: { new_chat: true, steer: true, new_chats_per_hour: 100 },
    browser: { enabled: false },
    desktop: { enabled: false },
  });

/**
 * Remote's schema defaults, with no transport enabled. `wake_relay` has no
 * default and may parse to `undefined`, which the hand-written config type does
 * not admit under exactOptionalPropertyTypes, so it is kept only when set.
 */
function starterRemote(): NonNullable<ForgeConfig['remote']> {
  const { wake_relay, ...remote } = RemoteConfigSchema.unwrap().parse({ enabled: false });
  return wake_relay ? { ...remote, wake_relay } : remote;
}

/**
 * Settings every starter carries: the tested agent setup, not just a model
 * list. Auto-compaction and the auto-created FORGE.md are off in the schema,
 * so a config without these lines silently runs without either. The 200K
 * output cap is only a ceiling — each request is clamped to the room the
 * context leaves.
 */
const STARTER_AGENT_SETTINGS = {
  agent_links: {
    open_panel: 'every_ask',
    panel_live_timeout_ms: 20_000,
    codex_liveness_timeout_ms: 15_000,
    headless_timeout_ms: 2_700_000,
  },
  // Off until setup turns them on: the agent bus, remote control and scheduled
  // jobs. The list of switches is `trustSwitches.ts`; the control server stays
  // on, because it is loopback only and the setup checks use it. The config
  // types are the parsed shapes, so agent_bus and remote take their schema
  // defaults here and the starter file spells them out. Remote is disabled with
  // no transport: Telegram still needs a bot token and pairing. Jobs
  // with none defined are inert.
  control_server: { enabled: true },
  agent_bus: AgentBusConfigSchema.unwrap().parse({ enabled: false }),
  remote: starterRemote(),
  jobs: { enabled: false, allowed_hosts: [], max_concurrent: 2, allow_cli_agents: false },
  forge_instructions: { auto_create: true },
  auto_compact: { enabled: true, at: 0.85, resume: true },
  // Enables `set_checkin` and long-task notes on new installs. `/checkin` writes
  // this key; deleting it stops notes mid-task.
  elapsed_time_note: { after_minutes: 60 },
  defaults: {
    sampling: { temperature: 0.6, top_p: 0.95, max_tokens: 200000 },
  },
} satisfies Partial<ForgeConfig>;

/** Builds a schema-valid starter config for selected direct llama.cpp models. */
export function makeLlamaCppStarterConfig(
  models: StarterLlamaCppModel[],
  binary: string,
): ForgeConfig {
  const first = models[0];
  if (!first) throw new Error('At least one llama.cpp model is required.');
  return {
    models: models.map(({ ggufPath, modelName, suggestion }) => ({
      name: modelName,
      provider: 'llama.cpp',
      gguf_path: ggufPath,
      spawn: {
        num_ctx: suggestion.numCtx,
        n_batch: suggestion.nBatch,
        flash_attn: suggestion.flashAttn,
      },
      // The family's recommended sampling; max_tokens comes from defaults.
      sampling: {
        temperature: suggestion.temperature,
        top_p: suggestion.topP,
        top_k: suggestion.topK,
      },
    })),
    active_model: first.modelName,
    llama_server: {
      binary,
      // 999, never -1: on current llama.cpp -1 means auto-fit, a silent CPU
      // spill (see LlamaServerArgs.ts). A model that does not fit now fails to
      // load with a message naming this setting.
      n_gpu_layers: 999,
      flash_attn_default: true,
      default_num_ctx: first.suggestion.numCtx,
    },
    permissions: DEFAULT_PERMISSIONS,
    ...STARTER_AGENT_SETTINGS,
  };
}

/** Builds a schema-valid starter config for models exposed by an Ollama daemon. */
export function makeOllamaStarterConfig(endpoint: string, modelNames: string[]): ForgeConfig {
  const first = modelNames[0];
  if (!first) throw new Error('At least one Ollama model is required.');
  return {
    models: modelNames.map((name) => ({
      name,
      provider: 'ollama',
      endpoint,
      num_ctx: 32768,
    })),
    active_model: first,
    llama_server: {},
    permissions: DEFAULT_PERMISSIONS,
    ...STARTER_AGENT_SETTINGS,
  };
}

/** CLI agents the wizard found on PATH. */
export interface FoundCliAgents {
  claude: boolean;
  codex: boolean;
}

/**
 * Adds a `provider: cli` entry for each CLI agent found. The `cli` value is the
 * bare command name, never the resolved path: `resolveCliExecutable` looks it up
 * on PATH at spawn, so the entry survives a CLI upgrade and another username.
 * `active_model` is left alone — a local model stays the default chat.
 */
export function withCliAgents(config: ForgeConfig, found: FoundCliAgents): ForgeConfig {
  const agents: ForgeConfig['models'] = [];
  if (found.claude) agents.push({ name: 'claude-code', provider: 'cli', cli: 'claude' });
  if (found.codex) agents.push({ name: 'codex', provider: 'cli', cli: 'codex' });
  return agents.length ? { ...config, models: [...config.models, ...agents] } : config;
}
