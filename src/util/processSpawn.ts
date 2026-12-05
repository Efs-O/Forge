import * as child_process from 'child_process';
import * as fs from 'fs';
import { terminateCliProcessTree } from '../cliAgents/cliProcess';
import { protectProcessTree } from './windowsJobKeeper';
import { RollingOutputCap } from './outputCap';
import { logDetachedRejection } from './detachedPromise';

/**
 * Canonical `spawn`-and-collect primitive. Lives here rather than in
 * `tools/execHelpers.ts` because that module imports `vscode`, and callers like
 * `tools/videoExtract.ts` must stay unit-testable outside the extension host.
 * `execHelpers` re-exports these names, so existing importers are unaffected.
 */
export interface SpawnResult {
  stdout: string;
  stderr: string;
  /** Characters discarded from the middle of stdout by the rolling cap. */
  stdoutDropped: number;
  /** Characters discarded from the middle of stderr by the rolling cap. */
  stderrDropped: number;
  exitCode: number | null;
}

export type ExecCommandErrorKind =
  | 'missing_cwd'
  | 'missing_executable'
  | 'timeout'
  | 'cancelled'
  | 'spawn_error'
  | 'invalid_shell_syntax'
  | 'policy_refusal';

export class ExecCommandError extends Error {
  constructor(
    readonly kind: ExecCommandErrorKind,
    readonly program: string,
    detail: string,
  ) {
    // Prose, not JSON. This message is read by the model as the result of the
    // call it just made -- the highest-salience prompt in the system -- and a
    // serialized object taught it nothing. `kind` and `program` remain
    // properties for code; they were noise in the string.
    super(`${program}: ${detail}`);
    this.name = 'ExecCommandError';
  }
}

/**
 * Canonical spawn `cwd` normaliser. VS Code's `Uri.fsPath` lower-cases the
 * Windows drive letter, so a workspace on `N:` arrives as `n:\...`. Node spawns
 * that happily, but tools that resolve module ids against `cwd` — anything on
 * Vite, vitest included — then key the same file under two spellings and load
 * two copies of their own module graph. vitest fails every file at `describe`
 * with "Cannot read properties of undefined (reading 'config')", which looks
 * like a broken test file and is really a broken path.
 *
 * Every spawn goes through here, so no caller has to remember this.
 */
export function normalizeSpawnCwd(cwd: string): string {
  if (process.platform !== 'win32') return cwd;
  return /^[a-z]:/u.test(cwd) ? cwd[0].toUpperCase() + cwd.slice(1) : cwd;
}

/**
 * Why cwd cannot be a working directory: absent, or not a folder. Any other
 * stat error (EACCES, …) is thrown, so the caller decides whether it matters.
 */
export function cwdProblem(cwd: string): 'missing' | 'not_folder' | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(normalizeSpawnCwd(cwd));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw error;
  }
  return stat.isDirectory() ? undefined : 'not_folder';
}

/** Return a typed spawn failure when cwd is absent or is not a directory. */
function spawnCwdFailure(cwd: string, program: string): ExecCommandError | undefined {
  let problem: ReturnType<typeof cwdProblem>;
  try {
    problem = cwdProblem(cwd);
  } catch {
    // Not a missing-cwd case; the caller reports the spawn's own error.
    return undefined;
  }
  if (problem === 'missing') {
    return new ExecCommandError('missing_cwd', program, `working directory does not exist: ${cwd}`);
  }
  if (problem === 'not_folder') {
    return new ExecCommandError(
      'missing_cwd',
      program,
      `working directory is not a folder: ${cwd}`,
    );
  }
  return undefined;
}

export function assertSpawnCwd(cwd: string, program: string): void {
  const failure = spawnCwdFailure(cwd, program);
  if (failure) throw failure;
}

export function spawnAndWait(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    // Cap each stream WHILE it is read, not after the process exits: a child
    // that writes gigabytes must not pin that much in memory for the life of
    // the call. The pipes keep draining (every chunk is consumed); only the
    // middle is dropped, so the head and tail the model wants are retained.
    const stdoutCap = new RollingOutputCap();
    const stderrCap = new RollingOutputCap();
    let settled = false;

    const proc = child_process.spawn(command, args, {
      shell: false,
      cwd: normalizeSpawnCwd(cwd),
      // Suppress terminal color at the source so most tools (vitest, npm, …)
      // emit no ANSI. NOT CI=true — that changes some runners' semantics.
      env: { ...process.env, ...extraEnv, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    // A timeout or an abort must take the command's whole tree, and on Windows
    // `taskkill /T` misses a child whose creator already exited: a timed-out
    // `sleep 20` under bash outlived the call (lab BUG-27).
    protectProcessTree(proc);

    const finish = (result: SpawnResult | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    const terminate = (): void => {
      // npm/npx often launch a shell shim then a Node process. Killing only
      // the shim leaves the test runner alive and its stdio open forever.
      logDetachedRejection(
        terminateCliProcessTree(proc),
        'util: terminate a timed-out process tree',
      );
    };
    const onAbort = (): void => {
      terminate();
      finish(new ExecCommandError('cancelled', command, 'process cancelled'));
    };
    const timer = setTimeout(() => {
      terminate();
      finish(new ExecCommandError('timeout', command, `process timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    // Stream-decoded, not per chunk: a chunk boundary inside a multi-byte
    // character (Greek, CJK, a test runner's ✓) decodes as U+FFFD otherwise.
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdoutCap.append(chunk);
    });
    proc.stderr.on('data', (chunk: string) => {
      stderrCap.append(chunk);
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      const cwdFailure = err.code === 'ENOENT' ? spawnCwdFailure(cwd, command) : undefined;
      finish(
        cwdFailure ??
          new ExecCommandError(
            err.code === 'ENOENT' ? 'missing_executable' : 'spawn_error',
            command,
            err.message,
          ),
      );
    });

    proc.on('close', (code) => {
      finish({
        stdout: stdoutCap.text(),
        stderr: stderrCap.text(),
        stdoutDropped: stdoutCap.dropped,
        stderrDropped: stderrCap.dropped,
        exitCode: code,
      });
    });
  });
}
