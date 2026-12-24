import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import { foldDrivePath } from '../util/drivePath';
import { terminateProcessTree } from '../cliAgents/cliProcess';
import { respacedExistingDir } from '../util/respacedPath';
import { protectProcessTree, warmWindowsJobKeeper } from '../util/windowsJobKeeper';
import { ShellOutputCollector } from './shellOutput';
import { logDetachedRejection } from '../util/detachedPromise';

export const MAX_OUTPUT_CHARS = 16_000;
export const MAX_OUTPUT_CHARS_CEILING = 32_000;
const MAX_EXEC_OUTPUT_LINES = 2_000;

type ExecOutputStream = 'both' | 'stdout' | 'stderr';

export interface ExecOutputOptions {
  /** Return the first N lines from each selected stream. */
  headLines?: number;
  /** Return the final N lines from each selected stream. */
  tailLines?: number;
  /** Maximum returned characters per selected stream. */
  maxChars?: number;
  /** Limit returned data to stdout, stderr, or both streams. */
  stream?: ExecOutputStream;
  /** Whether maxChars came from the request rather than the model default. */
  maxCharsExplicit?: boolean;
  /** Whether a request exceeded the model-scaled output bound. */
  maxCharsClamped?: boolean;
}

/**
 * Validates the bounded output-shaping controls accepted by `background execution`.
 * They intentionally affect only what returns to the model, never what is
 * executed, so they cover common pipe use cases without granting a shell.
 */
export function parseExecOutputOptions(
  args: Record<string, unknown>,
  outputLimit = MAX_OUTPUT_CHARS,
): ExecOutputOptions {
  const readBoundedInt = (key: string, max: number): number | undefined => {
    const value = args[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
      const fileAlternative =
        key === 'max_output_chars'
          ? ' Redirect command output to a file and read it with read_file for a larger text result.'
          : '';
      throw new Error(
        `background execution: ${key} must be an integer from 1 to ${max}.${fileAlternative}`,
      );
    }
    return value;
  };

  const headLines = readBoundedInt('head_lines', MAX_EXEC_OUTPUT_LINES);
  const tailLines = readBoundedInt('tail_lines', MAX_EXEC_OUTPUT_LINES);
  if (headLines !== undefined && tailLines !== undefined) {
    throw new Error('background execution: head_lines and tail_lines cannot be used together.');
  }
  const maxChars = readBoundedInt('max_output_chars', MAX_OUTPUT_CHARS_CEILING);
  const explicitMax = maxChars !== undefined;
  const rawStream = args['output_stream'];
  if (
    rawStream !== undefined &&
    rawStream !== 'both' &&
    rawStream !== 'stdout' &&
    rawStream !== 'stderr'
  ) {
    throw new Error('background execution: output_stream must be "both", "stdout", or "stderr".');
  }
  return {
    ...(headLines !== undefined ? { headLines } : {}),
    ...(tailLines !== undefined ? { tailLines } : {}),
    maxChars: Math.min(maxChars ?? outputLimit, outputLimit),
    maxCharsExplicit: explicitMax,
    ...(maxChars !== undefined && maxChars > outputLimit ? { maxCharsClamped: true } : {}),
    ...(rawStream !== undefined ? { stream: rawStream } : {}),
  };
}

// ── Workspace helpers ──────────────────────────────────────────────────────────

/**
 * Resolves command cwd lexically without filesystem access; approval hooks use
 * it before the handler's existence validation.
 *
 * A Git Bash or Cygwin spelling of a Windows drive path (`/n/x`,
 * `/cygdrive/n/x`) is folded to `N:/x` by `foldDrivePath` before the absolute
 * test: on Windows `path.isAbsolute('/n/x')` is true (a path from the root of
 * the current drive), so the POSIX spelling used to be taken as it is and
 * read as `C:/n/x` - a folder that does not exist. Off Windows, and for any
 * other spelling, `foldDrivePath` answers unchanged, so a relative cwd still
 * resolves from the workspace root.
 */
export function execCwdPreview(cwd: string | undefined): string | undefined {
  const root = defaultWorkspaceRoot();
  if (!root) return undefined;
  const requested = cwd?.trim();
  if (!requested) return normalizeSpawnCwd(root);
  const folded = foldDrivePath(requested);
  return normalizeSpawnCwd(path.isAbsolute(folded) ? folded : path.join(root, folded));
}

export interface ExecCwd {
  /** The folder the command actually ran in. */
  cwd: string;
  /**
   * Set when the requested folder did not exist and the same path with a space
   * where a separator was does: the model must be told which folder ran, or it
   * keeps writing the spelling that never existed.
   */
  note?: string;
}

export function resolveExecCwd(cwd: string | undefined): ExecCwd {
  // normalizeSpawnCwd here as well as at the spawn, so the cwd reported back to
  // the model is the same spelling the process actually ran under.
  const resolved = execCwdPreview(cwd);
  if (resolved === undefined) throw new Error('No workspace folder open');
  const problem = cwdProblem(resolved);
  if (problem === 'missing') {
    // The overwhelmingly common case is a separator written where the real
    // folder name has a space, so that folder is used and said out loud rather
    // than refused: a refusal only bought the same slip again.
    const respaced = respacedExistingDir(resolved);
    if (respaced !== undefined) {
      return {
        cwd: respaced,
        note:
          `Note: cwd ${JSON.stringify(cwd)} does not exist; ran in ${respaced} instead, ` +
          'the same path with a space where a separator was.',
      };
    }
    throw new Error(
      `shell: cwd ${JSON.stringify(cwd ?? resolved)} does not exist (resolved to ${resolved}). ` +
        'Create it first - write_file to a file inside it, or mkdir in the command - ' +
        'or leave cwd out.',
    );
  }
  if (problem === 'not_folder') {
    throw new Error(
      `shell: cwd ${JSON.stringify(cwd ?? resolved)} is not a folder (resolved to ${resolved}).`,
    );
  }
  return { cwd: resolved };
}

// ── Core spawn helper ──────────────────────────────────────────────────────────

/**
 * Process spawning lives in `util/processSpawn.ts` (no `vscode` import) so
 * vscode-free callers can use it. Re-exported here to keep existing importers
 * — and this module's own use below — on one name.
 */
export { spawnAndWait } from '../util/processSpawn';
import { cwdProblem, normalizeSpawnCwd } from '../util/processSpawn';

// ── ANSI stripping ───────────────────────────────────────────────────────────

// CSI escape matcher: ESC [ <params> <final-letter>. Covers SGR color (…m) and
// cursor/erase codes (…K, …G) that tools like vitest emit on stdout/stderr; left
// unstripped they pollute both the board display and the model's context.
// Written as a regex literal so the ESC byte is an escape, never a raw control char.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_PATTERN, '');
}

// ── Foreground run ────────────────────────────────────────────────────────────

/**
 * How to run one foreground command, plus the two job-object seams a test can
 * replace. `ShellPipelineJobKeeper.test.ts` measures what the job object does to
 * a Git Bash pipeline, and the switch has to be a dependency the caller passes
 * in — not a config key, not an environment variable shipped code reads.
 */
export interface ForegroundRunOptions {
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  /** Put the freshly spawned child in a killable job. Defaults to the keeper. */
  protectProcessTree?: (proc: ChildProcess) => void;
  /** Start the job helper before spawning. Defaults to `warmWindowsJobKeeper`. */
  warmJobKeeper?: () => Promise<void>;
}

/**
 * The environment every foreground spawn ships, built from what the caller
 * handed in: `FORGE_CONVERSATION_ID` is carried through when present, and the
 * git/color switches are Forge's own. Exported because
 * `ShellPipelineJobKeeper.test.ts` builds its bare-run baseline env from this
 * same function — the baseline cannot drift from what the arms run with, and
 * `runShellInForeground` below is its caller in src.
 */
export function foregroundSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    FORGE_CONVERSATION_ID: env.FORGE_CONVERSATION_ID,
    GIT_TERMINAL_PROMPT: '0',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
}

/** Runs a foreground command until its process tree exits; abort cleanup kills the tree, and POSIX-only detachment prevents orphaned descendants. */
export async function runShellInForeground(
  executable: string,
  args: string[],
  options: ForegroundRunOptions,
  output: ShellOutputCollector,
): Promise<{ code: number | null; timedOut: boolean; seconds: number }> {
  const started = Date.now();
  const { cwd, timeoutMs, env, signal } = options;
  const protect = options.protectProcessTree ?? protectProcessTree;
  // The job helper has to hold the job before this command's first fork, so it
  // is started before the spawn, not after it (`warmWindowsJobKeeper`). The
  // command already pays about 270 ms once per window for that.
  await (options.warmJobKeeper ?? warmWindowsJobKeeper)();
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, args, {
      shell: false,
      cwd: normalizeSpawnCwd(cwd),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: foregroundSpawnEnv(env),
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    });
    // The job object is the half of the tree kill that survives an MSYS2 forker:
    // `terminateProcessTree` below walks parent links, and a grandchild whose
    // creator already exited has none (lab BUG-27). This path has its own spawn
    // rather than `spawnAndWait`, so it needs the protection itself.
    protect(proc);
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ code, timedOut, seconds: (Date.now() - started) / 1000 });
    };
    // Resolve only once the tree is dead, or the next command races its files.
    let killing = false;
    const stop = (): void => {
      if (killing || settled) return;
      killing = true;
      clearTimeout(timer);
      logDetachedRejection(
        terminateProcessTree(proc).then(() => finish(null)),
        'tools: kill a timed-out exec process',
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    output.collect(proc.stdout);
    output.collect(proc.stderr);
    proc.once('error', reject);
    proc.once('close', (code) => !killing && finish(code));
    // A child the command left running (`notepad x & echo done`) inherits the
    // output pipes, so `close` waits for that child and the call ran to its
    // timeout, which then killed the child too. Once the shell itself has
    // exited, give the pipes a short grace to drain, then stop reading them.
    // The job keeper already releases such a child on `exit`
    // (`protectProcessTree`), so it keeps running.
    proc.once('exit', (code) => {
      if (killing || settled) return;
      const drain = setTimeout(() => {
        if (killing || settled) return;
        proc.stdout.destroy();
        proc.stderr.destroy();
        finish(code);
      }, EXIT_DRAIN_GRACE_MS);
      drain.unref();
    });
  });
}

/** How long a shell run waits for the output pipes to close after the shell has
 *  exited, before it stops reading pipes a leftover child holds. The foreground
 *  runner and the background manager share it (BL-111). */
export const EXIT_DRAIN_GRACE_MS = 1_000;
