import type {
  ImageGenerationConfig,
  ImageSearchConfig,
  VideoConfig,
  VoiceConfig,
} from './mediaTypes';
import type { MediaConfig } from './mediaSchema';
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

import type { ToolPermission } from '../tools/ToolRegistry';
import type { EmbeddingPromptStyle } from '../search/embeddingPrompts';
import type { AgentBusConfig, AgentLinksConfig } from './agentBusSchema';
import type { AgentBridgeConfig } from './agentBridgeSchema';
import type { ModelStarterConfig } from './modelStarterSchema';
import type { CloudRelayConfig } from './cloudRelaySchema';
export type { CloudRelayConfig } from './cloudRelaySchema';
import type { RemoteMediaConfig } from './remoteMediaSchema';
import type { RemoteContactsConfig } from './RemoteContactsConfig';
import type { DefaultsConfig, GroupConfig, ModelConfig, ProfileConfig } from './modelTypes';
import type { EngineConfig } from './engineSchema';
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

export interface LlamaServerConfig {
  /** Path to the llama-server binary. Required when any model uses provider: llama.cpp. */
  binary?: string;
  /** Arguments passed to every llama-server process before model-specific arguments. */
  extra_llama_server_args?: string[];
  /** Default GPU layers when the model doesn't override. Defaults to 999 (every
   *  layer). NOT -1: on llama.cpp b10430+ that means auto-fit, which silently
   *  leaves part of the model on the CPU. */
  n_gpu_layers?: number;
  /** Default context size when the model doesn't override. */
  default_num_ctx?: number;
  /** Batch size default. */
  n_batch?: number;
  /** Number of parallel request slots. */
  n_parallel?: number;
  /** KV-cache K quantization default (legacy int or llama.cpp string like q8_0). */
  type_k?: number | string;
  /** KV-cache V quantization default (legacy int or llama.cpp string like q8_0). */
  type_v?: number | string;
  /** Flash attention default. */
  flash_attn_default?: boolean;
  /** CPU thread count (0 = auto). */
  n_threads?: number;
  /** CPU thread count for batch processing. */
  n_threads_batch?: number;
  /** Host to bind llama-server. Defaults to 127.0.0.1. */
  host?: string;
  /** Port to bind llama-server. Defaults to 8080. */
  port?: number;
}

/** Opt-in machine-wide reuse for compatible direct llama.cpp servers. */
interface SharedRuntimeConfig {
  enabled: boolean;
}

export interface SearchConfig {
  provider: SearchProvider;
  /** API fallback used when DuckDuckGo is blocked, errors, or returns nothing. */
  fallback?: 'tavily';
  /** Secret key name in VS Code SecretStorage - never a raw key. */
  secret_key_name?: string;
  max_results?: number;
}

export type SearchProvider = 'duckduckgo' | 'tavily';

interface EmbeddingsConfig {
  enabled?: boolean;
  model_path?: string;
  port?: number;
  n_ctx?: number;
  device?: string; // llama.cpp `--device` list for the embedding server, e.g. `CUDA2`
  prompt_style?: EmbeddingPromptStyle;
  auto_index_on_search?: boolean;
  /** Ask before starting the embedding server when it is cold. */
  confirm_on_start?: boolean;
  /** Stop Forge-owned embedding server after this many idle milliseconds. */
  idle_timeout_ms?: number;
  max_file_size_kb?: number;
  include_globs?: string[];
  exclude_globs?: string[];
}

/** `jobs.gpu_gate` (validated by jobsSchema.ts). Absent means no sampled probe. */
export interface GpuGateConfig {
  /** nvidia-smi indices of the GPUs local models use. */
  gpus: number[];
  max_util_percent: number;
  max_idle_vram_mb: number;
  sample_seconds: number;
}

/** `jobs:` block (validated by jobsSchema.ts). Absent means no scheduler. */
interface JobsConfig {
  enabled: boolean;
  /** Absolute workspace folder whose window owns job scheduling and wake tasks. */
  home_workspace?: string;
  /** Outbound fetch gate: a job fetches only from a host in this list. */
  allowed_hosts: string[];
  /** How many jobs may run at once. */
  max_concurrent: number;
  allow_cli_agents: boolean; // unattended jobs may drive Claude Code / Codex (cliAgentGate)
  /** Model for agent tasks that name none; hand-edited, never moved by a tab switch. */
  default_model?: string;
  gpu_gate?: GpuGateConfig;
}

export interface ForgeConfig {
  models: ModelConfig[];
  active_model: string | null;
  /** Owner-only approval policy from `~/.forge/policy.yaml` (or, before the
   *  policy migration, the owner-only config file). Missing lists allow nothing. */
  approvals?: {
    always?: Array<{ key: string; workspace?: string }>;
    jobs?: Record<string, { allow: string[] }>;
    unattended_bus?: { allow: string[] };
    /** Owner switch (`~/.forge/policy.yaml`): open every chat the OWNER opens in
     *  Clanker. Absent means off. Tool-opened workers follow their parent instead. */
    clanker_new_chats?: boolean;
  };
  /**
   * Named engine definitions from `~/.forge/policy.yaml` (`policySchema.ts`).
   * A model says `engine: <name>` and `ConfigResolver.mergeGroupsIntoModel`
   * folds that engine's `start_command`, `stop_command`, `unload_path` and
   * `llama_server_binary` beneath the model's own fields, so every consumer sees
   * the same flat `ModelConfig` it always did. An unknown engine name is a load
   * error naming the model and the engine.
   */
  engines?: Record<string, EngineConfig>;
  /**
   * Hosts a `config.yaml` model `endpoint` may name besides loopback. Defined
   * and loaded in phase 2; enforced (a non-loopback host outside this list is a
   * load error) in phase 3, when config.yaml opens to agents.
   */
  model_hosts?: string[];
  /** Named shared config bundles ("boards") models opt into via `group`/`groups`. */
  groups?: Record<string, GroupConfig>;
  /** Shared request-time defaults applied beneath base facts and profiles (F6). */
  defaults?: DefaultsConfig;
  /** Named request-time role presets (F6). Referenced via `model@profile`. */
  profiles?: Record<string, ProfileConfig>;
  /** Migration shim: old suffixed model name → `base@profile` (F6). */
  aliases?: Record<string, string>;
  llama_server: LlamaServerConfig;
  shared_runtime?: SharedRuntimeConfig;
  search?: SearchConfig;
  embeddings?: EmbeddingsConfig;
  /** `view_video` frame extraction. Top-level only: tools are registered once
   *  at activation and never see the per-turn resolved model. */
  video?: VideoConfig;
  /** Optional local NUT UPS and LibreHardwareMonitor CPU sensors to show in the
   *  Monitor panel, plus whether the panel opens itself when a model server starts. */
  monitor?: { ups?: string; cpu?: string; auto_open?: boolean };
  /** Speech-to-text ingress. Off unless `enabled`. */
  voice?: VoiceConfig;
  /** `generate_image` backends. Absent means the tool is not advertised. */
  image_generation?: ImageGenerationConfig;
  /** Local video and music engines. Absent or disabled means no media generation tools. */
  media?: MediaConfig;
  /** Persistent agent jobs. Absent means no scheduler, no lease, no tool. */
  jobs?: JobsConfig;
  /**
   * The laptop-facing model starter (`127.0.0.1:<port>`), validated by
   * modelStarterSchema.ts. Absent means no listener: nothing is bound and no
   * remote client can start or load a desktop model. Reached over Tailscale
   * only through `tailscale serve`, which forwards to loopback.
   */
  model_starter?: ModelStarterConfig;
  /** Desktop cloud relay allowlist; absent or disabled means no listener. */
  cloud_relay?: CloudRelayConfig;
  /**
   * The laptop half of the desktop media relay (`remoteMediaSchema.ts`): ask the
   * desktop that already serves this laptop's models to render images. Absent
   * means off, and the block carries no address — the relay is
   * `groups['desktop-relay'].endpoint`'s origin.
   */
  remote_media?: RemoteMediaConfig;
  agent_bus?: AgentBusConfig;
  /** Opt-in paired-machine agent bridge; policy.yaml only. */
  agent_bridge?: AgentBridgeConfig;
  agent_links: AgentLinksConfig;
  /** Reverse image search. Absent means `image_search` is not advertised. */
  image_search?: ImageSearchConfig;
  log_level?: 'trace' | 'debug' | 'info' | 'warn' | 'error';
  /** Extra directories to scan for GGUF files (used by first-run wizard). */
  model_dirs?: string[];
  /** Absolute folders outside the workspace that delete_file and the file-writing tools may reach (read_file reads anywhere). */
  extra_file_roots?: string[];
  /** Path to a directory containing user-defined Nunjucks template overrides. */
  templates_dir?: string;
  /** Text injected into every system prompt via the template engine. */
  custom_instructions?: string;
  /** Workspace instruction-file behavior for native Forge agents. */
  forge_instructions?: {
    /** Create FORGE.md in each discovered repository when it is absent. */
    auto_create?: boolean;
  };
  /** Default thinking/channel stripping behavior, overridable per model. */
  strip_thinking_channels?: boolean;
  /** Maximum number of llama-server processes to keep alive simultaneously. Default: 1. */
  max_simultaneous_models?: number;
  /** Maximum warm direct-chat CLI processes. Default: 4. */
  max_cli_agents?: number;
  /** Dispose an idle direct-chat CLI process after this many milliseconds. Default: 900000. */
  cli_idle_timeout_ms?: number;
  /** Ollama daemon supervision. When a model's local Ollama endpoint refuses
   *  connection, Forge can start `ollama serve` itself (default: on). */
  ollama?: {
    /** Auto-start `ollama serve` when a local endpoint is down. Default: true. */
    auto_start?: boolean;
    /** Explicit path to the ollama executable. Default: `ollama` on PATH,
     *  then the standard install location under %LOCALAPPDATA% on Windows. */
    executable?: string;
  };
  /** Automatic context compaction. Off by default — compaction is the user's
   *  call, and it changes what the model can still see. */
  auto_compact?: {
    /** Run /compact automatically when the context passes `at`. Default: false. */
    enabled?: boolean;
    /** Fraction of the context window that triggers it. Default: 0.85.
     *  Deliberately not ~0.95: the summarization request sends the transcript,
     *  so it needs room left to run. */
    at?: number;
    /** After an automatic compaction, continue the active task from its summary
     *  and retained tail. Default: true. A user-typed /compact always resumes. */
    resume?: boolean;
  };
  /** The elapsed-time check-in. The block is the switch: present, it
   *  advertises the `set_checkin` tool (the model estimates its own task
   *  length) and `after_minutes` is the fallback note for a model that sets
   *  none. Absent block = off: no tool, no note, no schema tokens. 5–240;
   *  read live at every drain, so removing it stops the note mid-task. */
  elapsed_time_note?: { after_minutes: number };
  /** Forge's own event reminders (phase 1: "the file changed on disk since you
   *  read it", `src/agent/fileChangeReminder.ts`). ON by default: an absent
   *  block or an absent key means on, and only `file_changed: false` turns it
   *  off. Read live at every record and every drain, so switching it off mid-task
   *  takes effect on the next tool round with no reload. */
  event_reminders?: { file_changed?: boolean };
  /** Optional next-message hints; off unless explicitly true. */
  prompt_suggestions?: boolean;
  /** Desktop inventory refresh; automatic writes are opt-in. */
  remote_models?: { auto_refresh?: boolean };
  /** Exact agent-loop request bodies, retained only when explicitly enabled. */
  record_requests?: { enabled: boolean; max_mb: number; keep_hours: number };
  /** Optional localhost model-control API so an external orchestrator can ask
   *  Forge to load the right model on demand and discover its endpoint. */
  control_server?: {
    enabled?: boolean;
    /** Port for the localhost control API. Default: 8799. */
    port?: number;
  };
  /** Remote behavior only. Tokens and owner IDs live in SecretStorage. */
  remote?: {
    enabled: boolean;
    queue_limit: number;
    max_message_chars: number;
    rate_limit_per_minute: number;
    /** Seconds to keep a recognized /command before deleting it from Telegram; 0 disables. */
    delete_command_messages_after: number;
    /**
     * Seconds to keep Forge's reply to a /command — and ephemeral host
     * notifications such as "model unloaded" — before deleting them from
     * Telegram; 0 disables.
     */
    delete_command_replies_after: number;
    /** Maximum non-transient messages delivered from a locked-chat backlog. */
    unlock_backlog_max: number;
    /** Remote TOTP session policy. Enrollment/secrets remain in SecretStorage. */
    auth: {
      /** 0 disables inactivity expiry; otherwise 1–1440 minutes. */
      inactivity_timeout_minutes: number;
    };
    attachments: {
      enabled: boolean;
      retain_days: number | null;
      accept_pdf: boolean;
    };
    contacts: RemoteContactsConfig;
    workspace_aliases: Record<string, { path: string; display_name: string }>;
    /**
     * The `new-window` switch cap: how many VS Code windows a switch asked from
     * the phone may leave open. 1-12, default 5. `replace` adds no window and an
     * already-open folder is only focused, so this is checked for `new-window`
     * alone — see `RemoteWindowRegistry.ts`.
     */
    workspace_switch: { max_open_windows: number };
    /** Private-LAN receiver for a paired always-on WakeSleep relay. */
    wake_relay?: { enabled: boolean; host: string; port: number; relay_ip: string };
    telegram: { enabled: boolean };
    whatsapp: { enabled: boolean };
  };
  /** Tool permission gates. Defaults to read-only fs, no net/exec/git-write. */
  permissions?: {
    approval_timeout_minutes?: number;
    /** Extra secret-path patterns, added to the defaults in `tools/secretPaths.ts`,
     *  never replacing them. */
    secret_paths?: string[];
    /** Exact paths the secret gate may skip (a deploy job's one .env file). */
    secret_paths_allow?: string[];
    chats?: { new_chat?: boolean; steer?: boolean; new_chats_per_hour?: number };
    fs?: { read?: boolean; write?: boolean; delete?: boolean };
    net?: { search?: boolean; fetch?: boolean };
    exec?: { terminal?: boolean; headless?: boolean; shell?: 'pwsh' | 'powershell' | 'bash' };
    git?: { read?: boolean; write?: boolean };
    agents?: { delegate?: boolean; cloud_workers?: boolean };
    browser?: { enabled?: boolean };
    /**
     * `allow_vscode` (default false) opts in to controlling the ordinary VS Code
     * `code`/`code.exe` PROCESS — not a fork, not a title match, not the
     * `Chrome_WidgetWin_1` class. Inert while `enabled` is false, and each input
     * to a Code window still asks separately. See src/tools/desktop/targetWindowGate.ts.
     */
    desktop?: { enabled?: boolean; allow_vscode?: boolean };
  };
  /** Non-permission browser knobs (channel, headless, allowed_origins). */
  browser?: {
    channel?: 'chrome' | 'msedge' | 'chromium';
    headless?: boolean;
    allowed_origins?: string[];
  };
  /** Hosts `web_fetch` may reach without a card: exact hostnames or `*.suffix`
   *  wildcards. An empty list (the default) means every new host asks once per
   *  chat; see `src/tools/fetchHostApprovals.ts`. */
  fetch?: { allowed_hosts?: string[] };
  /** Execution sandbox settings. */
  exec?: {
    timeout_ms?: number;
    denylist_extra?: string[];
  };
  /**
   * Settings the tool layer reads at call time, validated by
   * `config/toolsSchema.ts`. Absent means off: no tool result changes for a
   * workspace that never asked for one.
   */
  tools?: {
    /**
     * Warn in the write result when a matching file reaches `warn_at` lines,
     * and say it is over the limit above `max` (`warn_at < max`, schema-checked).
     * `globs` absent means every file a content-writing tool writes; an empty
     * list matches nothing. Line count is what `wc -l` reports. Appended once,
     * by `tools/fileLengthWarning.ts`; see `docs/plans/V1_FINISH_PLAN.md` lane 5.
     */
    file_length_warning?: { warn_at: number; max: number; globs?: string[] };
    /**
     * The "new problems after this edit" note `edit_file`, `write_file` and
     * `apply_line_edits` append after their write: snapshot the file's
     * diagnostics, wait for the language service to settle, report only what the
     * write introduced (`tools/editDiagnostics.ts`). **On when absent** — the
     * only `tools:` block that is, because two seconds per edit was priced
     * against the shell rounds it replaces. `enabled: false` restores the old
     * results; `settle_ms` is the ceiling on the wait (0 reads once, at once).
     */
    edit_diagnostics?: { enabled?: boolean; settle_ms?: number; max_items?: number };
  };
  /**
   * Skills: folders of instructions plus tested scripts, discovered in the
   * shipped `resources/skills/`, `~/.forge/skills/` and the workspace's
   * `.forge/skills/` (`src/skills/`). Absent means on: the catalog is added to
   * the system prompt and `load_skill` is advertised. Set `enabled: false` to
   * omit both.
   */
  skills?: { enabled?: boolean };
  /** External MCP stdio servers whose tools are bridged into the tool registry. */
  mcp_servers?: McpServerConfig[];
}

/** One external MCP stdio server to spawn and bridge tools from. */
export interface McpServerConfig {
  /** Display name, used as a log/warning label. Does not prefix tool names. */
  name: string;
  /** Executable to spawn (absolute path recommended). */
  command: string;
  /** Command-line arguments passed to the executable. */
  args?: string[];
  /**
   * Cap on each tool result's length in chars before it enters the
   * conversation; oversized results are truncated with a visible marker.
   * Defaults to DEFAULT_MAX_RESULT_CHARS in mcpBridge.
   */
  max_result_chars?: number;
  /** Per-tool capability classification; unlisted MCP tools default to read. */
  tool_permissions?: Record<string, ToolPermission>;
  /**
   * Advertise this server's tools on every request instead of holding them
   * behind `load_tool_group` (a group named after the server). Default false:
   * the 2026-11-14 lab logs put 9 of the 11 tools of the one always-eager
   * server here at zero calls in 10 days, while every conversation paid its
   * 11,913 characters of schemas.
   */
  eager?: boolean;
}
