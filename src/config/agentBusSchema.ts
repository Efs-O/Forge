import { z } from 'zod';

/**
 * `agent_bus:` — messaging between Forge and the Claude Code / Codex sessions
 * already running (docs/plans/AGENT_MESSAGING_PLAN.md). Absent or disabled
 * means no `ask_agent` tool and no `/agent/*` routes, so a config
 * without it keeps the tool list, and with it the KV prefix, unchanged.
 */
/** `agent_bus.copilot_model` default; also used when there is no `agent_bus` block. */
const DEFAULT_COPILOT_MODEL = 'auto';

/** `agent_bus.antigravity_ide_store` default; also used when there is no
 *  `agent_bus` block, so a route that needs the store name asks the schema for
 *  it instead of carrying its own copy of the word `antigravity`. */
export const DEFAULT_ANTIGRAVITY_IDE_STORE = 'antigravity';

/** The longest one headless agent CLI run may be given, for both
 *  `agent_bus.cli_timeout_ms` and `agent_links.headless_timeout_ms`: 12 hours. */
const CLI_RUN_CEILING_MS = 43_200_000;

export const AgentBusConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** The Claude session asked when a call names none (its /rename name).
     *  Unset: the only live session open in this workspace. */
    claude_session: z.string().min(1).max(60).optional(),
    /** Claude Code executable: a bare name on PATH or an absolute path. */
    claude_cli: z.string().min(1).default('claude'),
    /** Thread id of an open Codex session (`codex resume <id>` in a terminal,
     *  with a writable sandbox that includes the bus folder). Needed only for
     *  `ask_agent` with `agent: codex`. */
    codex_thread: z.string().min(1).optional(),
    /** Codex executable: a bare name on PATH or an absolute path. */
    codex_cli: z.string().min(1).default('codex'),
    /** Copilot CLI executable: a bare name on PATH or an absolute path. */
    copilot_cli: z.string().min(1).default('copilot'),
    /** Model for a Forge-owned Copilot session (`--model`). Defaults to
     *  `auto`: with no flag the CLI runs its premium default model on every
     *  call. Applies at the next creation. */
    copilot_model: z.string().min(1).default(DEFAULT_COPILOT_MODEL),
    /** Model for a Forge-owned Codex session (`thread/start` `model`). Unset:
     *  the `~/.codex/config.toml` default. Applies at the next creation. */
    codex_model: z.string().min(1).optional(),
    /** Reasoning effort for a Forge-owned Codex session, passed to the
     *  app-server process as `-c model_reasoning_effort="<v>"`. Unset: the
     *  CLI's own default. Applies at the next creation. */
    codex_effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    /** Model for a Forge-owned Claude session (`--model`). Unset: the CLI's
     *  own default. Applies at the next creation. */
    claude_model: z.string().min(1).optional(),
    /** Reasoning effort for a Forge-owned Claude session (`--effort`). Unset:
     *  the CLI's own default. Applies at the next creation. */
    claude_effort: z.string().min(1).optional(),
    /** Antigravity CLI executable: a bare name on PATH or an absolute path. */
    antigravity_cli: z.string().min(1).default('agy'),
    /** Model for a Forge-owned Antigravity session (`--model`). Unset:
     *  the CLI's own default. Applies at the next creation. */
    antigravity_model: z.string().min(1).optional(),
    /** Reasoning effort for a Forge-owned Antigravity session (`--effort`).
     *  Unset: the CLI's own default. Applies at the next creation. */
    antigravity_effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    /** Which Antigravity conversation store an ask into a linked IDE chat points
     *  `agy` at with `--app_data_dir`: a name under `~/.gemini/`, not a path.
     *  `antigravity` is the IDE's own store; the CLI's is `antigravity-cli`. A
     *  wrong name does not fail at spawn — agy creates a fresh empty store — so
     *  the ask comes back saying the conversation was not found. */
    antigravity_ide_store: z.string().min(1).default(DEFAULT_ANTIGRAVITY_IDE_STORE),
    /** Longest one headless CLI run started by the agent bus (`ask_agent`, a
     *  relay from `forge.sh`) may take before its CLI is stopped, in
     *  milliseconds: 1 minute to 12 hours. Unset: `agent_links.headless_timeout_ms`
     *  (45 minutes). A caller that passes its own wait limit still wins. Read at
     *  the start of each run, so an edit applies to the next relay with no reload. */
    cli_timeout_ms: z.number().int().min(60_000).max(CLI_RUN_CEILING_MS).optional(),
    /** Absent means true: the agent board opens beside the editor, without
     *  taking focus, when an agent starts a thread on this repository. */
    board_auto_open: z.boolean().optional(),
  })
  .optional();

export const AgentLinksConfigSchema = z.object({
  open_panel: z.enum(['every_ask', 'never']).default('every_ask'),
  panel_live_timeout_ms: z.number().int().positive().default(20_000),
  /** Maximum time to wait for Codex thread discovery, in milliseconds. Defaults to 15 seconds. */
  codex_liveness_timeout_ms: z.number().int().positive().default(15_000),
  /** Longest one headless relay run (`forge.sh send … antigravity|codex|copilot`,
   *  or a Claude run started from a link) may take before its CLI is stopped, in
   *  milliseconds. Read at the start of each run, so an edit applies to the next
   *  relay with no reload. Defaults to 45 minutes, and the ceiling matches
   *  `agent_bus.cli_timeout_ms` (12 hours: an orchestration run that drives
   *  benchmarks and lanes outlasted the old 2-hour ceiling). A caller that passes its own `waitLimitMs` to `makeAskAgentRuntime`
   *  still wins. Deleting the key restores the default. */
  headless_timeout_ms: z.number().int().positive().max(CLI_RUN_CEILING_MS).default(2_700_000),
});
export type AgentLinksConfig = z.infer<typeof AgentLinksConfigSchema>;
