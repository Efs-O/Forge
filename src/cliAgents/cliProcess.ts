import { spawn, type ChildProcess } from 'child_process';
import {
  buildCliProcessInvocation,
  buildCliSpawnEnvironment,
  cliLabelFromExecutable,
  type CliProcessInvocation,
  type SpawnCliProcessOptions,
} from './cliInvocation';
import { protectProcessTree, beginTreeStop, finishStoppedTree } from '../util/windowsJobKeeper';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';

const log = getLogger();

export interface CliProcessExit {
  code: number | null;
  error?: Error;
}

/** Any argv token that looks like a credential is replaced rather than dropped,
 *  so the start line still shows the shape of the call. These are the shapes the
 *  CLIs actually carry: `--api-key`, `--anthropic-key`, `…token…`, `sk-…`. */
const SECRET_ARGV_TOKEN = /token|key|secret|^sk-/i;
const REDACTED_ARGV_TOKEN = '<redacted>';
/** A token that begins with `-` is another flag, not the value of the one before
 *  it, so it is never a secret to redact. */
const IS_FLAG = /^-/u;

/** Redacts every credential value in `argv` in both forms the CLIs use. A token
 *  that names a secret carries its own value when it is `--token=X` or `sk-X`,
 *  and puts it in the NEXT token when it is `--api-key X` — the second form was
 *  the half the old per-token rule missed, and `abc123` went into the log line
 *  and into `.forge/sessions/*.jsonl` in clear. A flag that does not name a
 *  secret keeps its value: `--model gpt` still shows `gpt`, which is what makes
 *  the line worth reading. */
function redactArgvTokens(argv: readonly string[]): string[] {
  const out = argv.map((arg) => (SECRET_ARGV_TOKEN.test(arg) ? REDACTED_ARGV_TOKEN : arg));
  for (let i = 0; i + 1 < out.length; i++) {
    if (IS_FLAG.test(argv[i]) && SECRET_ARGV_TOKEN.test(argv[i]) && !IS_FLAG.test(argv[i + 1])) {
      out[i + 1] = REDACTED_ARGV_TOKEN;
    }
  }
  return out;
}

/** Load the Forge output channel lazily to keep process helpers importable without VS Code.
 * Logging failure must not fail spawn; report it to `console.error` instead.
 */
function logCliStart(line: string): void {
  void import('../util/logger')
    .then(({ getLogger }) => getLogger().info(line))
    .catch((error: unknown) => {
      // eslint-disable-next-line no-console -- The channel was the report; this is its fallback.
      console.error('[cli-agent] start line could not be logged:', error, line);
    });
}

/**
 * Spawns an already-resolved CLI executable. npm-installed CLI `.cmd` shims
 * require an explicit cmd.exe invocation on Windows; real executables are
 * spawned directly.
 *
 * Every CLI cold start writes one diagnostic line; it includes argv but never environment values, which may contain user tokens.
 */
export function spawnCliProcess(
  options: SpawnCliProcessOptions,
  invocation: CliProcessInvocation = buildCliProcessInvocation(options),
): ChildProcess {
  const environment = buildCliSpawnEnvironment(process.env, options.env, invocation.refreshedPath);
  logCliStart(
    `[cli-agent] start ${cliLabelFromExecutable(options.executable, options.cliName)}` +
      ` file=${invocation.file}` +
      ` wrapped=${invocation.windowsCmdWrapped}` +
      ` args=${JSON.stringify(redactArgvTokens(invocation.args))}` +
      ` cwd=${options.cwd}` +
      ` pathSource=${invocation.pathSource}`,
  );
  const proc = spawn(invocation.file, invocation.args, {
    cwd: options.cwd,
    env: environment,
    stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    // POSIX: make the child a process-group leader so terminateProcessTree can
    // signal the whole tree with process.kill(-pid). Without this, a CLI agent
    // that forks its own subprocesses leaves them running after the direct
    // child is killed. Windows kills via a taskkill /T job instead, so detached
    // is irrelevant there.
    ...(process.platform !== 'win32' ? { detached: true } : {}),
    ...(invocation.windowsCmdWrapped ? { windowsVerbatimArguments: true } : {}),
  });
  // A CLI agent forks its own subprocesses, and on Windows those escape a
  // `taskkill /T` when their creator exits (see windowsJobKeeper.ts).
  protectProcessTree(proc);
  return proc;
}

/** Resolves on the first process exit or spawn error. */
export function waitForCliProcessExit(proc: ChildProcess): Promise<CliProcessExit> {
  return new Promise<CliProcessExit>((resolve) => {
    proc.once('exit', (code) => resolve({ code }));
    proc.once('error', (error) => resolve({ code: null, error }));
  });
}

/** What `signalWindowsTree` asks for, so a test can watch the order on any OS. */
export interface WindowsTreeDeps {
  spawnTaskkill?: (pid: number) => ChildProcess;
  beginStop?: (pid: number | undefined) => boolean;
  finishStop?: (pid: number | undefined) => boolean;
  settle?: (done: () => void, ms: number) => void;
}

/** Stop one Windows process tree by marking the job, running `taskkill /T /F`, then closing it.
 * Keep the parent and stop token until taskkill returns; still run it for unprotected trees.
 */
export function signalWindowsTree(
  proc: ChildProcess,
  onDone: () => void,
  deps: WindowsTreeDeps = {},
): void {
  const begin = deps.beginStop ?? beginTreeStop;
  const finishStop = deps.finishStop ?? finishStoppedTree;
  const spawnTaskkill =
    deps.spawnTaskkill ??
    ((pid: number): ChildProcess =>
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      }));
  const settle = deps.settle ?? ((done: () => void, ms: number): void => void setTimeout(done, ms));
  begin(proc.pid);
  const pid = proc.pid;
  if (pid === undefined) {
    settle(onDone, 0);
    return;
  }
  const killer = spawnTaskkill(pid);
  // The walk is over, so the parent is of no further use: close the job and the
  // kernel takes everything that joined it, parent links or not.
  const afterWalk = (): void => {
    finishStop(pid);
    settle(onDone, 250);
  };
  const fallback = (): void => {
    try {
      proc.kill();
    } catch (error) {
      // Already gone; taskkill's failure was "process not found".
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        log.warn(`[cliProcess] fallback kill of pid ${pid} failed: ${describeError(error)}`);
      }
    }
    afterWalk();
  };
  killer.once('exit', (code) => (code === 0 ? afterWalk() : fallback()));
  killer.once('error', fallback);
}

/**
 * Terminates a Forge-owned CLI process tree. Windows sweeps the job object (see
 * `windowsJobKeeper.ts`) and runs `taskkill /T /F`, resolving when it returns;
 * POSIX sends SIGTERM then SIGKILL after a grace period. Cleanup never waits
 * longer than six seconds.
 */
export function terminateProcessTree(proc: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    if (process.platform === 'win32' && proc.pid) {
      signalWindowsTree(proc, finish);
    } else {
      proc.once('exit', finish);
      proc.once('error', finish);
      // POSIX: signal the whole process group, not just the direct child. The
      // child is a group leader (spawned detached), so -pid reaches every
      // descendant it forked. If it is not a group leader (e.g. a child from
      // spawnAndWait, which does not detach), -pid matches no group and we fall
      // back to signalling the direct child, preserving the old behaviour.
      const pid = proc.pid;
      const signalTree = (sig: NodeJS.Signals): boolean => {
        if (pid !== undefined) {
          try {
            process.kill(-pid, sig);
            return true;
          } catch (error) {
            // Not a group leader, or the group is already gone — fall through to
            // signalling the direct child. Anything else is worth one line.
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              log.warn(`[cliProcess] group kill -${pid} ${sig} failed: ${describeError(error)}`);
            }
          }
        }
        try {
          proc.kill(sig);
          return true;
        } catch {
          // The process (and its group) already exited.
          return false;
        }
      };
      if (!signalTree('SIGTERM')) {
        finish();
        return;
      }
      setTimeout(() => signalTree('SIGKILL'), 5000);
    }
    setTimeout(finish, 6000);
  });
}

/** Backward-compatible name for CLI adapters. */
export const terminateCliProcessTree = terminateProcessTree;
