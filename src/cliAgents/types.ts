/**
 * Shared types for the `provider: cli` external agent driver (docs/plans/CONFIG_OVERHAUL_PLAN.md
 * §2.4/§4 step 7). Forge spawns an already-logged-in CLI (Claude Code, Codex) as a
 * full-rights external agent using its own tools — Forge never injects its tool
 * registry or runs its own tool-calling loop for these.
 */

export type CliAgentName = 'claude' | 'codex' | 'copilot' | 'antigravity';

export interface CliAgentEvent {
  /** 'text': assistant text delta. 'status': concise tool-use status line, e.g. "[claude: Edit src/foo.ts]". */
  kind: 'text' | 'status';
  text: string;
}

export type CliAgentRunStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out';

export interface CliAgentRunResult {
  status: CliAgentRunStatus;
  finalText: string;
  error?: string;
  /** Persistent Claude session / Codex thread identifier returned by the CLI. */
  sessionId?: string;
}

/** Mutation callbacks a per-CLI adapter uses while parsing one output line. */
export interface CliParseContext {
  emitText(text: string): void;
  emitStatus(text: string): void;
  setFinal(text: string): void;
  appendFinal(text: string): void;
  setError(text: string): void;
  setSessionId(sessionId: string): void;
}

interface CliInvocationOptions {
  sessionId?: string;
  createSessionId?: string;
  sessionTitle?: string;
  model?: string;
  effort?: string;
  /** Name of the conversation store to run against, resolved under `~/.gemini/`
   *  and passed as `--app_data_dir <name>`. Antigravity only: it lets a headless
   *  run write into the IDE's own chat instead of the CLI's. No other CLI takes
   *  a store, and none is passed when this is unset. */
  appDataDir?: string;
}

export interface CliAdapter {
  readonly name: CliAgentName;
  /** Build the CLI-specific argv (excluding the executable itself). */
  buildArgs(task: string, options?: CliInvocationOptions): string[];
  /** Parse one line of the CLI's streamed stdout (stream-json / JSONL). */
  handleLine(line: string, ctx: CliParseContext): void;
  /** Extra environment variables for the spawned CLI. */
  readonly spawnEnv?: Readonly<Record<string, string>>;
}

/**
 * The `cli` config field only tells us the executable (bare name or path) —
 * it does not declare which CLI it is. We infer it from the basename, since
 * scope is fixed to exactly these three CLIs (plan §2.4). Ambiguous names
 * throw instead of defaulting to Claude: a misconfigured executable must fail
 * loudly, not silently run the wrong agent.
 */
export function inferCliAgentName(cli: string): CliAgentName {
  const base = (cli.replace(/\\/g, '/').split('/').pop() ?? '')
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
  if (base.includes('codex')) return 'codex';
  if (base.includes('copilot')) return 'copilot';
  if (base.includes('claude')) return 'claude';
  if (base === 'agy' || base.includes('antigravity')) return 'antigravity';
  throw new Error(
    `Cannot infer the CLI agent from executable "${cli}" — name it claude, codex, copilot, or agy/antigravity.`,
  );
}
