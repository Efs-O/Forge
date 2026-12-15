import { z } from 'zod';
import { isAbsolute } from 'path';
import { CacheTypeSchema, GroupSchema } from './schemaShared';
import { VoiceConfigSchema, validateVoiceConfig } from './voiceSchema';
import { ImageGenerationConfigSchema } from './imageGenerationSchema';
import { MediaConfigSchema } from './mediaSchema';
import { JobsConfigSchema } from './jobsSchema';
import { ModelStarterConfigSchema, validateModelStarterConfig } from './modelStarterSchema';
import { EnginesSchema, ModelHostsSchema } from './engineSchema';
import { CloudRelayConfigSchema, validateCloudRelayConfig } from './cloudRelaySchema';
import { RemoteMediaConfigSchema, validateRemoteMediaConfig } from './remoteMediaSchema';
import { AgentBusConfigSchema, AgentLinksConfigSchema } from './agentBusSchema';
import { AgentBridgeConfigSchema, refineBridgeControlPort } from './agentBridgeSchema';
import { ImageSearchConfigSchema } from './imageSearchSchema';
import { FetchConfigSchema } from './fetchSchema';
import { BrowserConfigSchema } from './browserSchema';
import { MonitorConfigSchema } from './monitorSchema';
import { TopLevelVideoConfigSchema } from './videoSchema';
import { PermissionsSchema } from './permissionsSchema';
import {
  ActiveModelSchema,
  DefaultsSchema,
  ProfileSchema,
  ModelConfigSchema,
  effectiveGroupField,
  validateRemoteStartEntry,
} from './modelSchema';
import { RemoteConfigSchema } from './remoteSchema';
import { ToolsConfigSchema, SkillsConfigSchema } from './toolsSchema';
import { NATIVE_LAZY_GROUP_NAMES } from './toolGroupNames';

const ToolPermissionSchema = z.enum(
  [
    'read',
    'write',
    'delete',
    'terminal',
    'headless',
    'search',
    'fetch',
    'git-read',
    'git-write',
    'delegate',
  ],
  {
    error:
      'MCP tool permission must be one of: read, write, delete, terminal, headless, search, fetch, git-read, git-write, delegate',
  },
);
/** `control_server.port` when the block names none; mirrors ControlServer's DEFAULT_PORT. */
const DEFAULT_CONTROL_SERVER_PORT = 8799;

/** `llama_server:` — the defaults every llama.cpp model inherits unless it overrides. */
export const LlamaServerConfigSchema = z.object({
  /** Path to the llama-server binary. Required when any model uses provider: llama.cpp. */
  binary: z.string().min(1).optional(),
  /** Arguments passed to every llama-server process before model-specific
   *  arguments. Deliberately NOT `LlamaExtraArgsSchema`: this is the owner's
   *  `policy.yaml` block, which an agent cannot edit, so a raw bind, model or
   *  slot flag here is a decision the owner made on purpose. The config.yaml
   *  lists (`modelSchema.ts`, `schemaShared.ts`'s `SpawnSchema`) are guarded. */
  extra_llama_server_args: z.array(z.string()).optional(),
  /** Default GPU layers when the model doesn't override. Defaults to 999 (every
   *  layer). NOT -1: on llama.cpp b10430+ that means auto-fit, which silently
   *  leaves part of the model on the CPU. */
  n_gpu_layers: z.number().int().optional(),
  /** Default context size when the model doesn't override. */
  default_num_ctx: z.number().int().positive().optional(),
  /** Batch size default. */
  n_batch: z.number().int().positive().optional(),
  /** Number of parallel request slots. */
  n_parallel: z.number().int().positive().optional(),
  /** KV-cache K quantization default (legacy int or llama.cpp string like q8_0). */
  type_k: CacheTypeSchema.optional(),
  /** KV-cache V quantization default (legacy int or llama.cpp string like q8_0). */
  type_v: CacheTypeSchema.optional(),
  /** Flash attention default. */
  flash_attn_default: z.boolean().optional(),
  /** CPU thread count (0 = auto). */
  n_threads: z.number().int().min(0).optional(),
  /** CPU thread count for batch processing. */
  n_threads_batch: z.number().int().min(0).optional(),
  /** Host to bind llama-server. Defaults to 127.0.0.1. */
  host: z.string().optional(),
  /** Port to bind llama-server. Defaults to 8080. */
  port: z.number().int().min(1).max(65535).optional(),
});

/** Opt-in machine-wide reuse for compatible direct llama.cpp servers. */
const SharedRuntimeSchema = z.object({ enabled: z.boolean() }).optional();

/**
 * `brave` remains in the enum so the refine can name the removed provider and
 * give an actionable replacement; otherwise Zod rejects it with a generic enum
 * error first.
 */
// Tombstone: delete after 1.0.0 (test/unit/Tombstones.test.ts).
export const SearchConfigSchema = z
  .object({
    provider: z.enum(['duckduckgo', 'tavily', 'brave']),
    fallback: z.enum(['tavily', 'brave']).optional(),
    secret_key_name: z.string().min(1).optional(),
    max_results: z.number().int().positive().optional(),
  })
  .superRefine((search, ctx) => {
    for (const field of ['provider', 'fallback'] as const) {
      if (search[field] !== 'brave') continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message:
          'Brave was removed from Forge on 2026-11-05. ' +
          (field === 'provider'
            ? 'Set search.provider to "duckduckgo" (no key) or "tavily" (needs a key).'
            : 'Set search.fallback to "tavily", or delete the line.'),
      });
    }
  });

/** `embeddings:` — the local embedding server the code search index uses. */
const EmbeddingsConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    model_path: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    // Embedding model's context window. Also pins --batch-size/--ubatch-size,
    // which must be >= the largest chunk or llama.cpp rejects it (HTTP 500).
    n_ctx: z.number().int().positive().optional(),
    // llama.cpp `--device` value: `CUDA2`, or `none` for CPU only. Absent means
    // llama.cpp's default, which spreads over every visible GPU.
    device: z
      .string()
      .regex(/^[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*$/)
      .optional(),
    // Task prefixes applied to documents and queries. `gemma` is correct for
    // EmbeddingGemma only — it would corrupt nomic-embed/bge results. Changing
    // this invalidates the stored index and forces a rebuild.
    prompt_style: z.enum(['gemma', 'none']).optional(),
    auto_index_on_search: z.boolean().optional(),
    confirm_on_start: z.boolean().optional(),
    idle_timeout_ms: z.number().int().positive().optional(),
    max_file_size_kb: z.number().int().positive().optional(),
    include_globs: z.array(z.string().min(1)).optional(),
    exclude_globs: z.array(z.string().min(1)).optional(),
  })
  .optional();

const ExecConfigSchema = z
  .object({
    timeout_ms: z.number().int().positive().default(30000),
    denylist_extra: z.array(z.string()).optional(),
  })
  .optional();

/** Owner-edited approval policy. There are deliberately no defaults here: an
 *  absent allow list grants nothing, and `approval_timeout_minutes` remains a
 *  separate owner-set permission. */
const ApprovalAllowListSchema = z
  .object({
    allow: z.array(z.string().min(1)),
  })
  .strict();

const ApprovalsConfigSchema = z
  .object({
    always: z
      .array(
        z
          .object({
            key: z.string().min(1),
            workspace: z.string().min(1).optional(),
          })
          .strict(),
      )
      .optional(),
    jobs: z.record(z.string().min(1), ApprovalAllowListSchema).optional(),
    unattended_bus: ApprovalAllowListSchema.optional(),
    /** Owner switch: every chat the OWNER opens starts in Clanker. Absent means
     *  off, and this is not on by default for a new install. A chat a tool opens
     *  (`message_chat action:"new"`) keeps following its parent, not this switch. */
    clanker_new_chats: z.boolean().optional(),
  })
  .strict()
  .optional();

/**
 * One external MCP stdio server to spawn and bridge tools from. Named so
 * `types.ts` can derive `McpServerConfig` from it instead of restating the shape.
 */
export const McpServerConfigSchema = z.object({
  /** Display name, used as a log/warning label. Does not prefix tool names. */
  name: z.string().min(1),
  /** Executable to spawn (absolute path recommended). */
  command: z.string().min(1),
  /** Command-line arguments passed to the executable. */
  args: z.array(z.string()).optional(),
  /**
   * Cap on each tool result's length in chars before it enters the
   * conversation; oversized results are truncated with a visible marker.
   * Defaults to DEFAULT_MAX_RESULT_CHARS in mcpBridge.
   */
  max_result_chars: z.number().int().positive().optional(),
  /**
   * Per-tool capability classification; unlisted MCP tools default to read.
   * Narrower than `ToolPermission`: the two desktop/browser permissions are
   * Forge-internal tiers an MCP tool cannot be given.
   */
  tool_permissions: z.record(z.string(), ToolPermissionSchema).optional(),
  /**
   * Advertise this server's tools on every request instead of holding them
   * behind `load_tool_group`. Defaults to false to avoid paying schema cost for
   * tools that are not used.
   */
  eager: z.boolean().optional(),
});

/** One gate, or the list of commands that may each satisfy it. A workspace that
 *  lets `npm run ci` stand for its tests says so with a list, because matching
 *  one fixed substring against the command gets it wrong both ways. */
const GateCommandSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

/** The workspace's declared gate commands (plan §1C, Q2). Present, the stop
 *  checks fire; absent, they are inert. Mirrors `GateDeclaration` in
 *  `src/agent/stopChecks.ts`. */
const GateCommandsSchema = z.object({
  /** Command(s) that satisfy the test gate, e.g. `vitest` or `npm run ci`. */
  tests: GateCommandSchema,
  /** Command(s) that satisfy the type-check gate, e.g. `npm run type-check`. */
  typecheck: GateCommandSchema,
  /** Roots whose changes are source changes (type-check required). Default `['src']`.
   *  Never an empty list: `[]` would silently switch S1 off. */
  source_roots: z.array(z.string().min(1)).min(1).optional(),
  /** Roots whose changes are test-only. Default `['test']`. Same rule. */
  test_roots: z.array(z.string().min(1)).min(1).optional(),
});

/** The top-level shape, kept as a value so `policySchema.ts` can pick the blocks
 *  that belong in `~/.forge/policy.yaml` without restating any of them. */
export const ForgeConfigShape = {
  models: z.array(ModelConfigSchema).default([]),
  active_model: ActiveModelSchema.default(null),
  /** Named shared config bundles ("boards") models opt into via `group`/`groups`. */
  groups: z.record(z.string(), GroupSchema).optional(),
  /** Shared request-time defaults applied beneath base facts and profiles (F6). */
  defaults: DefaultsSchema.optional(),
  /** Named request-time role presets (F6). Referenced via `model@profile`. */
  profiles: z.record(z.string(), ProfileSchema).optional(),
  /** Migration shim: old suffixed model name → `base@profile` (F6). */
  aliases: z.record(z.string(), z.string().min(1)).optional(),
  /** Global llama.cpp defaults every model inherits unless it overrides. */
  llama_server: LlamaServerConfigSchema.default({}),
  shared_runtime: SharedRuntimeSchema,
  search: SearchConfigSchema.optional(),
  embeddings: EmbeddingsConfigSchema,
  /** `view_video` frame extraction. Top-level only: tools are registered once
   *  at activation and never see the per-turn resolved model. */
  video: TopLevelVideoConfigSchema,
  /** Optional local NUT UPS and LibreHardwareMonitor CPU sensors to show in the
   *  Monitor panel, plus whether the panel opens itself when a model server starts. */
  monitor: MonitorConfigSchema,
  /** Speech-to-text ingress. Off unless `enabled`. */
  voice: VoiceConfigSchema,
  /** `generate_image` backends. Absent means the tool is not advertised. */
  image_generation: ImageGenerationConfigSchema,
  /** Local video and music engines. Absent or disabled means no media generation tools. */
  media: MediaConfigSchema.optional(),
  /** Persistent agent jobs. Absent means no scheduler, no lease, no tool. */
  jobs: JobsConfigSchema,
  /**
   * The laptop-facing model starter (`127.0.0.1:<port>`), validated by
   * modelStarterSchema.ts. Absent means no listener: nothing is bound and no
   * remote client can start or load a desktop model. Reached over Tailscale
   * only through `tailscale serve`, which forwards to loopback.
   */
  model_starter: ModelStarterConfigSchema,
  /** Desktop cloud relay allowlist; absent or disabled means no listener. */
  cloud_relay: CloudRelayConfigSchema,
  /**
   * The laptop half of the desktop media relay (`remoteMediaSchema.ts`): ask the
   * desktop that already serves this laptop's models to render images. Absent
   * means off, and the block carries no address — the relay is
   * `groups['desktop-relay'].endpoint`'s origin.
   */
  remote_media: RemoteMediaConfigSchema,
  agent_bus: AgentBusConfigSchema,
  /** Opt-in paired-machine agent bridge; policy.yaml only. */
  agent_bridge: AgentBridgeConfigSchema.optional(),
  agent_links: AgentLinksConfigSchema.default({
    open_panel: 'every_ask',
    panel_live_timeout_ms: 20_000,
    codex_liveness_timeout_ms: 15_000,
    headless_timeout_ms: 2_700_000,
  }),
  /** Reverse image search. Absent means `image_search` is not advertised. */
  image_search: ImageSearchConfigSchema,
  log_level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).optional(),
  /** Extra directories to scan for GGUF files (used by first-run wizard). */
  model_dirs: z.array(z.string()).optional(),
  /** Absolute folders outside the workspace that delete_file and the file-writing tools may reach (read_file reads anywhere). */
  extra_file_roots: z.array(z.string().refine(isAbsolute, 'must be an absolute path')).optional(),
  /** Path to a directory containing user-defined Nunjucks template overrides. */
  templates_dir: z.string().optional(),
  /** Text injected into every system prompt via the template engine. */
  custom_instructions: z.string().optional(),
  /** Workspace instruction-file behavior for native Forge agents. */
  forge_instructions: z
    .object({
      /** Create FORGE.md in each discovered repository when it is absent. */
      auto_create: z.boolean().optional(),
    })
    .optional(),
  /** Default thinking/channel stripping behavior, overridable per model. */
  strip_thinking_channels: z.boolean().optional(),
  /** Maximum number of llama-server processes to keep alive simultaneously. Default: 1. */
  max_simultaneous_models: z.number().int().min(1).max(8).optional(),
  /** Maximum warm direct-chat CLI processes. Default: 4. */
  max_cli_agents: z.number().int().min(1).max(32).optional(),
  /** Dispose an idle direct-chat CLI process after this many milliseconds. Default: 900000. */
  cli_idle_timeout_ms: z.number().int().min(1000).optional(),
  /** Ollama daemon supervision. When a model's local Ollama endpoint refuses
   *  connection, Forge can start `ollama serve` itself (default: on). */
  ollama: z
    .object({
      /** Auto-start `ollama serve` when a local endpoint is down. Default: true. */
      auto_start: z.boolean().optional(),
      /** Explicit path to the ollama executable. Default: `ollama` on PATH,
       *  then the standard install location under %LOCALAPPDATA% on Windows. */
      executable: z.string().min(1).optional(),
    })
    .optional(),
  /** Automatic context compaction. Off by default — compaction is the user's
   *  call, and it changes what the model can still see. */
  auto_compact: z
    .object({
      /** Run /compact automatically when the context passes `at`. Default: false. */
      enabled: z.boolean().optional(),
      /** Fraction of the context window that triggers it. Default: 0.85.
       *  Deliberately not ~0.95: the summarization request sends the transcript,
       *  so it needs room left to run. Upper bound below 1: the summarization
       *  call still needs context to run. */
      at: z.number().min(0.5).max(0.95).optional(),
      /** After an automatic compaction, continue the active task from its summary
       *  and retained tail. Default: true. A user-typed /compact always resumes. */
      resume: z.boolean().optional(),
    })
    .optional(),
  /**
   * The elapsed-time check-in. The block is the switch: present, it advertises
   * the `set_checkin` tool (the model estimates its own task length) and
   * `after_minutes` is the fallback note for a model that sets none. Absent
   * block = off: no tool, no note, no schema tokens. 5–240; read live at every
   * drain, so removing it stops the note mid-task. The floor of 5 keeps a "nag
   * every minute" setting impossible.
   */
  elapsed_time_note: z
    .object({
      after_minutes: z.number().int().min(5).max(240),
    })
    .optional(),
  /** Forge's own event reminders (phase 1: "the file changed on disk since you
   *  read it", `src/agent/fileChangeReminder.ts`). ON by default: an absent
   *  block or an absent key means on, and only `file_changed: false` turns it
   *  off. Read live at every record and every drain, so switching it off mid-task
   *  takes effect on the next tool round with no reload. */
  event_reminders: z.object({ file_changed: z.boolean().optional() }).optional(),
  /** Optional next-message hints; off unless explicitly true. */
  prompt_suggestions: z.boolean().optional(),
  /** Desktop inventory refresh; automatic writes are opt-in. */
  remote_models: z.object({ auto_refresh: z.boolean().optional() }).strict().optional(),
  /** Exact agent-loop request bodies, retained only when explicitly enabled. */
  record_requests: z
    .object({
      enabled: z.boolean(),
      max_mb: z.number().int().min(1).max(10_000),
      keep_hours: z.number().int().min(1).max(720),
    })
    .optional(),
  /** Optional localhost model-control API so an external orchestrator can ask
   *  Forge to load the right model on demand and discover its endpoint. */
  control_server: z
    .object({
      enabled: z.boolean().optional(),
      /** Port for the localhost control API. Default: 8799. */
      port: z.number().int().min(1).max(65535).optional(),
    })
    .optional(),
  /** Remote behavior only. Tokens and owner IDs live in SecretStorage. */
  remote: RemoteConfigSchema,
  /** Tool permission gates. Defaults to read-only fs, no net/exec/git-write. */
  permissions: PermissionsSchema,
  /** Owner-only approval policy from `~/.forge/policy.yaml` (or, before the
   *  policy migration, the owner-only config file). Missing lists allow nothing. */
  approvals: ApprovalsConfigSchema,
  /** Non-permission browser knobs (channel, headless, allowed_origins). */
  browser: BrowserConfigSchema,
  /** Hosts `web_fetch` may reach without a card: exact hostnames or `*.suffix`
   *  wildcards. An empty list (the default) means every new host asks once per
   *  chat; see `src/tools/fetchHostApprovals.ts`. */
  fetch: FetchConfigSchema,
  /** Execution sandbox settings. */
  exec: ExecConfigSchema,
  /** Tool-layer settings; absent means every tool behaves as it always has. */
  tools: ToolsConfigSchema,
  /**
   * Skills: instruction folders the model can open with `load_skill`. Absent
   * means on; `enabled: false` omits the catalog and `load_skill` schema
   * (`toolsSchema.ts`).
   */
  skills: SkillsConfigSchema,
  /**
   * Workspace memory index settings. `index_max_lines` caps how many newest
   * memory lines are injected into a new chat's opening turn context (default 24).
   */
  memories: z
    .object({
      index_max_lines: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * The workspace's declared gate commands (plan §1C). Present, the stop checks
   * (S1 "a gate ran if code changed" and S2 "no leftovers list") are on; absent,
   * both are inert. Tokens are whole-command substrings the shell must contain
   * after a mutation, e.g. `vitest` and `npm run type-check`.
   */
  gate_commands: GateCommandsSchema.optional(),
  /**
   * Named engine definitions from `~/.forge/policy.yaml` (`policySchema.ts`).
   * A model says `engine: <name>` and `ConfigResolver.mergeGroupsIntoModel`
   * folds that engine's `start_command`, `stop_command`, `unload_path` and
   * `llama_server_binary` beneath the model's own fields, so every consumer sees
   * the same flat `ModelConfig` it always did. An unknown engine name is a load
   * error naming the model and the engine.
   */
  engines: EnginesSchema,
  /**
   * Hosts a `config.yaml` model `endpoint` may name besides loopback. Defined
   * and loaded in phase 2; enforced (a non-loopback host outside this list is a
   * load error) in phase 3, when config.yaml opens to agents.
   */
  model_hosts: ModelHostsSchema,
  /** External MCP stdio servers whose tools are bridged into the tool registry. */
  mcp_servers: z.array(McpServerConfigSchema).optional(),
};

type ForgeConfigInput = z.output<z.ZodObject<typeof ForgeConfigShape>>;
type ModelInput = ForgeConfigInput['models'][number];
type EngineInput = NonNullable<ForgeConfigInput['engines']>[string];

function validateEagerGroups(
  value: { eager: string[] } | undefined,
  path: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  const validGroups = NATIVE_LAZY_GROUP_NAMES.join(', ');
  for (const [index, group] of (value?.eager ?? []).entries()) {
    if ((NATIVE_LAZY_GROUP_NAMES as readonly string[]).includes(group)) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...path, 'eager', index],
      message: `Unknown native tool group "${group}". Valid groups: ${validGroups}`,
    });
  }
}

function validateModelTokenCount(
  provider: string,
  tokenCount: string | undefined,
  index: number,
  ctx: z.RefinementCtx,
): void {
  if (!tokenCount) return;
  if (provider === 'llama.cpp' && tokenCount !== 'tokenize' && tokenCount !== 'estimate') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'token_count'],
      message: 'token_count for provider: llama.cpp must be tokenize or estimate',
    });
  }
  if (
    provider === 'openai-compatible' &&
    tokenCount !== 'tokenize' &&
    tokenCount !== 'count_tokens' &&
    tokenCount !== 'estimate'
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'token_count'],
      message:
        'token_count for provider: openai-compatible must be tokenize, count_tokens, or estimate',
    });
  }
  if (provider !== 'llama.cpp' && provider !== 'openai-compatible' && tokenCount !== 'estimate') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'token_count'],
      message: `token_count for provider: ${provider} must be estimate`,
    });
  }
}

function validateOpenAICompatibleLauncherFields(
  model: ModelInput,
  provider: string,
  engine: EngineInput | undefined,
  index: number,
  ctx: z.RefinementCtx,
): void {
  if (provider === 'openai-compatible') return;
  if (model.unload_path) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'unload_path'],
      message: `unload_path is only for provider: openai-compatible (got ${provider})`,
    });
  }
  if (model.stop_on_exit !== undefined || model.stop_command || engine?.stop_command) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'stop_on_exit'],
      message: `stop_on_exit and stop_command are only for provider: openai-compatible (got ${provider})`,
    });
  }
  if (model.start_command) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'start_command'],
      message: `start_command is only for provider: openai-compatible (got ${provider})`,
    });
  }
}

function validateModelEngineAndCommands(
  model: ModelInput,
  provider: string,
  engine: EngineInput | undefined,
  index: number,
  ctx: z.RefinementCtx,
): void {
  // Since phase 2 a model can inherit these four facts from its `engine` in
  // `~/.forge/policy.yaml`, so a requirement that a field exists has to count
  // the engine's copy: otherwise a migrated Strata — whose `stop_command` and
  // `unload_path` now live in the engine it names — would fail its own schema
  // for a field the engine already supplies. The "only for provider:
  // openai-compatible" refusals below stay keyed to the model's own field, on
  // purpose: a model that names a launcher itself is the one being judged.
  validateOpenAICompatibleLauncherFields(model, provider, engine, index, ctx);
  const hasUnload = model.unload_path !== undefined || engine?.unload_path !== undefined;
  const hasStopCommand = model.stop_command !== undefined || engine?.stop_command !== undefined;
  const hasStartCommand = model.start_command !== undefined || engine?.start_command !== undefined;
  if (hasStartCommand && !hasUnload) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'start_command'],
      message: 'start_command requires unload_path (a managed server Forge can also start)',
    });
  }
  if (model.stop_on_exit === true && !hasStopCommand) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'stop_command'],
      message: 'stop_command is required when stop_on_exit is true',
    });
  }
  if (model.stop_on_exit === true && !hasUnload) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'unload_path'],
      message: 'unload_path is required when stop_on_exit is true',
    });
  }
}

function validateModelConfigEntry(
  model: ModelInput,
  index: number,
  cfg: ForgeConfigInput,
  ctx: z.RefinementCtx,
): void {
  const provider =
    model.provider ?? effectiveGroupField(model, cfg.groups, 'provider') ?? 'llama.cpp';
  const endpoint = model.endpoint ?? effectiveGroupField(model, cfg.groups, 'endpoint');
  const tokenCount = model.token_count ?? effectiveGroupField(model, cfg.groups, 'token_count');
  if (provider === 'llama.cpp' && !model.gguf_path) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'gguf_path'],
      message: 'gguf_path is required for provider: llama.cpp',
    });
  }
  if (provider === 'cli' && !model.cli) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'cli'],
      message: 'cli is required for provider: cli',
    });
  }
  validateModelTokenCount(provider, tokenCount, index, ctx);
  if ((provider === 'ollama' || provider === 'openai-compatible') && !endpoint) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'endpoint'],
      message: `endpoint is required for provider: ${provider} (directly, or via a referenced group)`,
    });
  }
  const engine = model.engine ? cfg.engines?.[model.engine] : undefined;
  validateModelEngineAndCommands(model, provider, engine, index, ctx);
  // A `remote_start` entry is another machine's server. The refusals live
  // with the field itself, in modelSchema.ts; `provider` and `endpoint` are
  // passed in because either may be inherited from a referenced group.
  validateRemoteStartEntry(model, provider, endpoint, ['models', index], ctx);
  if (
    // openai-compatible may omit it: local servers usually take no key.
    (provider === 'openrouter' || provider === 'openai') &&
    !model.api_key_secret
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models', index, 'api_key_secret'],
      message: `api_key_secret is required for provider: ${provider}`,
    });
  }
}

function validateGlobalConfigRequirements(cfg: ForgeConfigInput, ctx: z.RefinementCtx): void {
  // A model carrying its own `llama_server_binary` never reads the global
  // one, so it must not be what forces the global to exist: a config whose
  // only local model points at a patched fork is complete without it. A model
  // that inherits its binary from its engine is in the same position — it runs
  // the engine's program and never looks at the global one either.
  const localModelsNeedingGlobalBinary = cfg.models.filter(
    (m) =>
      (m.provider ?? effectiveGroupField(m, cfg.groups, 'provider') ?? 'llama.cpp') ===
        'llama.cpp' &&
      !(m.llama_server_binary ?? cfg.engines?.[m.engine ?? '']?.llama_server_binary),
  );
  if (localModelsNeedingGlobalBinary.length > 0 && !cfg.llama_server.binary) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['llama_server', 'binary'],
      message:
        'llama_server.binary is required when any model uses provider: llama.cpp without its ' +
        'own llama_server_binary',
    });
  }
  if (cfg.embeddings?.enabled && !cfg.embeddings.model_path) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['embeddings', 'model_path'],
      message: 'embeddings.model_path is required when embeddings.enabled: true',
    });
  }
  if (cfg.embeddings?.enabled && !cfg.llama_server.binary) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['llama_server', 'binary'],
      message: 'llama_server.binary is required when embeddings.enabled: true',
    });
  }
  if (cfg.voice?.keep_model_loaded !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['voice', 'keep_model_loaded'],
      message: 'voice.keep_model_loaded never worked and has been replaced by voice.server.enabled',
    });
  }
}

export const ForgeConfigSchema = z.object(ForgeConfigShape).superRefine((cfg, ctx) => {
  refineBridgeControlPort(
    cfg.agent_bridge,
    cfg.control_server?.port ?? DEFAULT_CONTROL_SERVER_PORT,
    ctx,
  );
  validateEagerGroups(cfg.defaults?.tool_groups, ['defaults', 'tool_groups'], ctx);
  for (const [name, group] of Object.entries(cfg.groups ?? {})) {
    validateEagerGroups(group.tool_groups, ['groups', name, 'tool_groups'], ctx);
  }
  cfg.models.forEach((model, index) =>
    validateEagerGroups(model.tool_groups, ['models', index, 'tool_groups'], ctx),
  );
  if (cfg.models.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['models'],
      message: 'At least one model is required',
    });
  }
  cfg.models.forEach((model, index) => validateModelConfigEntry(model, index, cfg, ctx));
  validateGlobalConfigRequirements(cfg, ctx);
  validateVoiceConfig(cfg.voice, ctx);
  validateModelStarterConfig(
    cfg.model_starter,
    cfg.control_server,
    DEFAULT_CONTROL_SERVER_PORT,
    ctx,
  );
  validateCloudRelayConfig(cfg, DEFAULT_CONTROL_SERVER_PORT, ctx);
  validateRemoteMediaConfig(cfg, ctx);
});
