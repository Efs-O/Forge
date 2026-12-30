/**
 * The `shell` handler's steps, in the order its refusals must land: validate the
 * call, honour the refusal the classifier raised, decide whether a background run
 * reports back, build the child's environment, then run it — in the background or
 * the foreground.
 *
 * Split out of `shellTool.ts` for the 100-line and complexity caps on its
 * handler. The split is by step, not by handing a bag to everything: `planShellCall`
 * refuses what cannot run and says what will, `shellRefusalMessage` turns a refused
 * classification into the error text the model reads, `shellWakePlan` decides who
 * hears about a finished background run, `shellEnvironment` builds what the child
 * sees, and the two runners own their own result text. `formatResult` moved here
 * with the foreground runner, the only code that reads it.
 */
import { unattendedConversations } from '../chat/unattendedConversations';
import { withFreshWindowsPath, type WindowsUserPathDeps } from '../cliAgents/windowsUserPath';
import { type BackgroundExecutionManager } from './BackgroundExecutionManager';
import { runShellInForeground } from './execHelpers';
import { warmWindowsJobKeeper } from '../util/windowsJobKeeper';
import { withPathEntry } from './shellPathEnv';
import type { ShellClassification } from './shellPolicy';
import { clankerMayRunShellRefusal } from './shellToolCallGate';
import type { ShellKind } from './shellCommandTokens';
import { retryGrepCommand } from './shellGrepRetry';
import { ShellOutputCollector, sigabrtNote, type CappedShellOutput } from './shellOutput';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import { appendElevationResultNote } from './shellScriptFiles';
import { andChainHint, gitIdentityHint, pwshHint } from './commandHints';
import { errorCode } from '../util/errorCode';
import { shellTimeoutPlan, type ShellTimeoutRun } from './shellToolTimeout';
import type { ToolHandlerContext } from './toolContract';

/** What this call may run: the validated command, the shell it runs in, and how
 *  long it gets. `timeoutPlan` — not `args['run_in_background']` — decides whether
 *  the rest of the call runs detached, because a `timeout` over the foreground
 *  limit moves the call to the background instead of refusing it. */
export interface ShellCallPlan {
  command: string;
  shell: ShellKind;
  timeoutPlan: ShellTimeoutRun;
  background: boolean;
  /** The kill timer: the caller's `timeout`, or the 120-second default. */
  timeout: number;
  /** The `cwd` exactly as the caller wrote it, for the work-folder guard. The
   *  resolved folder is the handler's to read, since resolving it is its step. */
  suppliedCwd: string | undefined;
}

/** Refuse a call that cannot run, in the order the refusals were always raised:
 *  a missing command, a `cwd` that is not a path, a `timeout` the plan cannot
 *  carry, a `shell` override that only exists on Windows. Nothing here starts a
 *  process or touches the filesystem beyond the Git Bash probe `shellFor` makes. */
export function planShellCall(
  args: Record<string, unknown>,
  platform: NodeJS.Platform,
  shellFor: (requested: unknown) => ShellKind,
): ShellCallPlan {
  if (typeof args['command'] !== 'string' || args['command'].length === 0)
    throw new Error('shell: command must be a non-empty string.');
  if (args['cwd'] !== undefined && typeof args['cwd'] !== 'string')
    throw new Error('shell: cwd must be a string.');
  // A `timeout` over the foreground limit is not refused: the plan moves the
  // call to the background, so it — not `args['run_in_background']` — decides
  // how the rest of this handler runs.
  const timeoutPlan = shellTimeoutPlan(args['timeout'], args['run_in_background'] === true);
  if ('error' in timeoutPlan) throw new Error(timeoutPlan.error);
  if (
    args['shell'] !== undefined &&
    (platform !== 'win32' || !['pwsh', 'bash'].includes(String(args['shell'])))
  ) {
    throw new Error('shell: shell can be pwsh or bash on Windows only.');
  }
  return {
    command: args['command'],
    shell: shellFor(args['shell']),
    timeoutPlan,
    background: timeoutPlan.runInBackground,
    timeout: typeof args['timeout'] === 'number' ? args['timeout'] : 120_000,
    suppliedCwd: typeof args['cwd'] === 'string' ? args['cwd'] : undefined,
  };
}

/**
 * True when this turn is a scheduled job run. The agent_task runner marks its
 * conversation with the job's meta for the whole turn, so the shell tool reads
 * that marker instead of threading a "is this a job" argument through every
 * caller: a job turn has already written its RESULT: line, and a wake turn
 * would report the same run again, so a job run keeps the opt-in default.
 */
function isAgentTaskTurn(conversationId: string | undefined): boolean {
  if (!conversationId) return false;
  return unattendedConversations.jobMeta(conversationId) !== undefined;
}

/** The refusal a classified call carries, or nothing when it may run. Attended
 *  Clanker mode may let a non-owner, non-deny-list refusal through, and the rule's
 *  own `refusal` text wins word for word: it is quoted in the docs and pinned by a
 *  test, so the composed form would be a second home for the same claim. */
export function shellRefusalMessage(
  classified: ShellClassification,
  context: Pick<ToolHandlerContext, 'clankerMode' | 'conversationId'> | undefined,
): string | undefined {
  if (classified.classification !== 'refused') return undefined;
  if (
    clankerMayRunShellRefusal(
      classified,
      context?.clankerMode === true,
      context?.conversationId !== undefined && !unattendedConversations.has(context.conversationId),
    )
  )
    return undefined;
  return (
    classified.rule?.refusal ??
    `shell: ${classified.rule?.description ?? 'command refused'} (deny list) — ${classified.rule?.alternative ?? 'choose a safe alternative'}`
  );
}

/** Whether a finished background run should wake this chat.
 *
 * On by default for a background command in a chat: a flag that has to be
 * remembered at launch and cannot be added later made an agent that forgot it
 * spend four rounds polling. `false` is the opt-out (a server the agent does not
 * want to hear about); a scheduled job run keeps the opt-in default (see
 * `isAgentTaskTurn`); an explicit flag wins either way, and an omitted flag with
 * no conversation arms nothing and errors nothing. */
export function shellWakePlan(
  args: Record<string, unknown>,
  background: boolean,
  conversationId: string | undefined,
): boolean {
  const notifyOnExit = args['notify_on_exit'];
  if (notifyOnExit === true && !background)
    throw new Error('shell: notify_on_exit requires run_in_background=true.');
  if (notifyOnExit === true && !conversationId)
    throw new Error('shell: notify_on_exit requires a conversation.');
  return notifyOnExit !== false && (notifyOnExit === true || !isAgentTaskTurn(conversationId));
}

/** What the child process sees: the bundled ripgrep and (on Windows) Git Bash on
 *  PATH, the conversation this call belongs to, and no interactive git prompts.
 *  On Windows the base is also refreshed from the registry, so a CLI installed
 *  while VS Code was open is found by `where` without a restart. It also says how
 *  the call runs, so a script can tell it: `FORGE_SHELL_TIMEOUT_MS` is the call's
 *  kill timer (only when a number is passed) and `FORGE_SHELL_BACKGROUND=1` marks
 *  a detached run (only when `background` is true). The CI-hold wait reads both. */
export async function shellEnvironment(input: {
  env?: NodeJS.ProcessEnv | undefined;
  ripgrepDir?: (() => string | undefined) | undefined;
  platform: NodeJS.Platform;
  gitBash: () => string | undefined;
  conversationId: string | undefined;
  timeoutMs?: number | undefined;
  background?: boolean | undefined;
  /** The registry reader for that refresh. Production leaves it out and runs
   *  `reg.exe`; a test injects one, so no unit test reads the registry. */
  pathDeps?: WindowsUserPathDeps | undefined;
}): Promise<NodeJS.ProcessEnv> {
  // An outer Forge shell's values must not leak into this call: a foreground wait
  // that inherited FORGE_SHELL_BACKGROUND=1 would refuse to hold.
  const {
    FORGE_SHELL_TIMEOUT_MS: _timeout,
    FORGE_SHELL_BACKGROUND: _background,
    ...base
  } = input.env ?? process.env;
  // A CLI installed while VS Code was open is on the registry's PATH and not on
  // the host's. The refresh runs before the two folders below are added, so Git
  // Bash stays first, and only when the caller handed no `env` of its own: an
  // explicit one is an override, and the tests that pass `{ PATH: '' }` mean it.
  const refreshed =
    input.env === undefined
      ? await withFreshWindowsPath(base, input.platform, input.pathDeps)
      : base;
  return {
    ...withPathEntry(
      withPathEntry(refreshed, input.ripgrepDir?.()),
      input.platform === 'win32' ? input.gitBash() : undefined,
      'prepend',
    ),
    ...(input.conversationId ? { FORGE_CONVERSATION_ID: input.conversationId } : {}),
    ...(typeof input.timeoutMs === 'number'
      ? { FORGE_SHELL_TIMEOUT_MS: String(input.timeoutMs) }
      : {}),
    ...(input.background === true ? { FORGE_SHELL_BACKGROUND: '1' } : {}),
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function formatResult(
  code: number | null,
  seconds: number,
  timedOut: boolean,
  text: string,
): string {
  const note = sigabrtNote(code);
  return (
    `exit ${code ?? 'null'} · ${seconds.toFixed(1)} s${timedOut ? ' · timed out' : ''}\n${text}` +
    (note ? `\nNote: ${note}` : '')
  );
}

/** Start the command detached and report the `execution_id` it answers with. */
export async function runShellInBackground(input: {
  manager: BackgroundExecutionManager;
  resolved: { command: string; args: string[] };
  cwd: string;
  cwdNote: string | undefined;
  timeoutMs: number | undefined;
  timeoutNote: string | undefined;
  env: NodeJS.ProcessEnv;
  wakeOnExit: boolean;
  conversationId: string | undefined;
  elevatedProcess: boolean | undefined;
}): Promise<string> {
  // The job helper must hold the job before the command's first fork.
  await warmWindowsJobKeeper();
  const start = await input.manager.start({
    command: input.resolved.command,
    args: input.resolved.args,
    cwd: input.cwd,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    env: input.env,
    ...(input.wakeOnExit && input.conversationId
      ? { notifyConversationId: input.conversationId }
      : {}),
  });
  return appendElevationResultNote(
    [
      ...(input.cwdNote ? [input.cwdNote] : []),
      `execution_id: ${start.id}`,
      `status: ${start.status}`,
      `pid: ${start.pid ?? 'unknown'}`,
      ...(input.timeoutNote ? [input.timeoutNote] : []),
    ].join('\n'),
    input.elevatedProcess,
  );
}

/** One result-note line: only when one is present, always newline-terminated. */
function noteLine(note: string | undefined): string {
  return note ? `${note}\n` : '';
}

/** The secret-path taint of a foreground read: the chat that ran the command is
 *  marked so its next fetch is judged; the store may be the per-call or the
 *  global one, and a background run never gets here. */
function markSecretTaint(
  context: ToolHandlerContext | undefined,
  fallback: import('./exfilTaint').ExfilTaintStore | undefined,
  classified: ShellClassification,
  command: string,
): void {
  if (!classified.readSecretIgnoringAllowList) return;
  (context?.exfilTaint ?? fallback)?.markConversationReadSecret(
    context?.conversationId,
    classified.readSecretIgnoringAllowList,
    `shell "${command}"`,
  );
}

/** 134 is SIGABRT — the code `sigabrtNote` explains. */
const SIGABRT_EXIT = 134;

/** What one foreground spawn produced, with its capped output. */
interface ForegroundAttempt {
  code: number | null;
  timedOut: boolean;
  seconds: number;
  capped: CappedShellOutput;
}

/** The foreground-run options both attempts share. */
type ForegroundRunSeam = Pick<
  Parameters<typeof runShellForeground>[0],
  'cwd' | 'timeout' | 'env' | 'context'
>;

/** Spawn once with a FRESH collector: `finish()` is one-shot, so a retry cannot
 *  reuse the first attempt's collector. */
async function runForegroundAttempt(
  seam: ForegroundRunSeam,
  resolved: { command: string; args: string[] },
): Promise<ForegroundAttempt> {
  const output = new ShellOutputCollector(
    seam.context?.conversationId ?? 'unknown',
    seam.context?.toolCallId ?? 'unknown',
    seam.context?.outputLimits?.shellInlineChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.shellInlineChars,
  );
  const result = await runShellInForeground(
    resolved.command,
    resolved.args,
    {
      cwd: seam.cwd,
      timeoutMs: seam.timeout,
      env: seam.env,
      signal: seam.context?.abortSignal,
    },
    output,
  );
  const capped = await output.finish();
  return { ...result, capped };
}

/** Replace the bash `-c` command argument — the LAST element of resolved.args
 *  (`invocation()` pushes it, `shellTool.ts:138`). Undefined when the args hold
 *  no command slot to replace. */
function withBashCommand(
  resolved: { command: string; args: string[] },
  command: string,
): { command: string; args: string[] } | undefined {
  if (resolved.args.length === 0) return undefined;
  const args = [...resolved.args];
  args[args.length - 1] = command;
  return { command: resolved.command, args };
}

/** Whether a first attempt's SIGABRT is one the merged-grep retry may recover:
 *  bash, `read_only` (so no stage can write or run a script — and the
 *  transformer's allowlist closes the `awk -f` / `sort --compress-program`
 *  leaks), and the `-i` grep shapes the retry merges. A retry re-runs the whole
 *  line, so anything else keeps the original result with the note. */
function canRetryGrepAbort(
  attempt: ForegroundAttempt,
  shell: ShellKind,
  classified: ShellClassification,
): boolean {
  return (
    attempt.code === SIGABRT_EXIT && shell === 'bash' && classified.classification === 'read_only'
  );
}

/** Run the command to its exit and format what it printed. The spill-file
 *  collector is built per attempt, so a long run's tail is still readable after
 *  the inline cap; a command that printed a secret path taints the chat for its
 *  next fetch, allow list or not.
 *
 *  A foreground bash run that aborts (134) as `read_only` gets ONE retry with
 *  the grep patterns merged (`shellGrepRetry.ts`): background runs keep the
 *  note only, and a retry that also aborts reports the ORIGINAL result with
 *  `sigabrtNote` unchanged. A retry cut short by a timeout or abort (a null
 *  code) is reported as-is — its own truncated output, without the SIGABRT
 *  note — because that abort was requested. The record and the hints name the
 *  command that produced the reported result. */
export async function runShellForeground(input: {
  resolved: { command: string; args: string[] };
  cwd: string;
  cwdNote: string | undefined;
  timeout: number;
  env: NodeJS.ProcessEnv;
  context: ToolHandlerContext | undefined;
  classified: ShellClassification;
  shell: ShellKind;
  command: string;
  exfilTaint?: import('./exfilTaint').ExfilTaintStore | undefined;
  /** One line naming the CI-lock holder this call waited for, when it waited. */
  waitNote?: string | undefined;
}): Promise<string> {
  try {
    const seam: ForegroundRunSeam = {
      cwd: input.cwd,
      timeout: input.timeout,
      env: input.env,
      context: input.context,
    };
    let command = input.command;
    let attempt = await runForegroundAttempt(seam, input.resolved);
    if (canRetryGrepAbort(attempt, input.shell, input.classified)) {
      const rewritten = retryGrepCommand(input.command, input.cwd);
      const retried = rewritten === null ? undefined : withBashCommand(input.resolved, rewritten);
      if (rewritten !== null && retried !== undefined) {
        const second = await runForegroundAttempt(seam, retried);
        if (second.code !== SIGABRT_EXIT) {
          attempt = second;
          command = rewritten;
        }
      }
    }
    const { code, timedOut, seconds } = attempt;
    const capped = attempt.capped;
    // The stop checks' evidence (plan §1C): this command ran, with its exit
    // code and the output the model saw. A refusal never reaches here, so only
    // real runs are recorded.
    input.context?.turnEvidence?.recordCommand(command, code, capped.text);
    // The command printed a secret path into this chat, allow list or not,
    // so its next fetch is judged; a background run is not marked, as its
    // output never reaches the chat.
    markSecretTaint(input.context, input.exfilTaint, input.classified, input.command);
    return appendElevationResultNote(
      noteLine(input.waitNote) +
        noteLine(input.cwdNote) +
        formatResult(code, seconds, timedOut, capped.text) +
        pwshHint(input.shell, code, command) +
        andChainHint(input.shell, code, timedOut, command) +
        gitIdentityHint(capped.text),
      input.classified.elevatedProcess,
    );
  } catch (error) {
    if (errorCode(error) === 'ENOENT' && input.shell === 'pwsh') {
      throw new Error(
        'pwsh: PowerShell 7 is missing. Install PowerShell 7 using the MSI, or set permissions.exec.shell: powershell.',
      );
    }
    throw error;
  }
}
