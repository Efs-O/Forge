/**
 * The mechanical CI-lock wait (plan Part 2): before the shell tool runs a
 * HEAVY command — `vitest`, `tsc`, `eslint`, `npm run test|lint|type-check|
 * check:*` — it reads the lock at `lockPath()` (`scripts/ci-lock.mjs:21`) and
 * waits while another live holder holds it. `npm run ci` is excluded: the lock
 * script already waits for that one itself. So is `check:push`: it reads git
 * and the CI proof only, runs no suite, and queueing the owner's push behind a
 * 20-minute build only delays it (the terminal `pre-push` hook never waited).
 *
 * The wait bound is its own, 45 minutes, mirroring `WAIT_LIMIT_MS`; on expiry
 * the call is REFUSED, naming `wait-ci-free.mjs` and the holder — it never runs
 * anyway, and the command, when it does start, gets its full own timeout.
 * A lock whose holder pid is gone, or whose pid is alive but whose recorded
 * process start time no longer matches (a recycled pid), is treated as free.
 * An unreadable lock file lets the call proceed with one line; serialization
 * stays with `ci-lock.mjs`.
 *
 * `run_in_background: true` returns the job id at once: the background job owns
 * the wait, because the command is spawned by a wrapper (`CI_WAIT_WRAPPER_SOURCE`)
 * that waits first. Stopping the job kills the wrapper before it spawns anything.
 */
import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { osProcessStartMsAsync, START_TIME_TOLERANCE_MS } from '../agentMesh/state/hostIdentity';
import { sleepOrThrow } from '../util/abortableSleep';
import { errorCode } from '../util/errorCode';
import { isJsonObject, parseJson } from '../util/jsonInput';
import { isProcessAlive } from '../util/processLiveness';
import { getLogger } from '../util/logger';
import { CI_WAIT_WRAPPER_SOURCE } from './ciWaitWrapperSource';
import { segmentPrograms } from './shellProgramPosition';

/** Mirrors `WAIT_LIMIT_MS` in `scripts/ci-lock.mjs`. */
const CI_LOCK_WAIT_LIMIT_MS = 45 * 60_000;
/** Mirrors `POLL_MS` in `scripts/ci-lock.mjs`. */
const CI_LOCK_POLL_MS = 5_000;

/** The lock record as `scripts/ci-lock.mjs` writes it, plus the holder's
 *  process start time (`startedAt`, epoch ms) that marks a recycled pid. Older
 *  records carry no `startedAt`; those are judged by liveness alone. */
export interface CiLockRecord {
  pid?: number;
  childPid?: number | null;
  token?: string;
  cwd?: string;
  command?: string;
  started?: string;
  startedAt?: number | null;
  /** The child's OS start time, so a recycled child number is not read as the run. */
  childStartedAt?: number | null;
}

/** Programs that make a command heavy when they ARE the program run. */
const HEAVY_PROGRAMS = new Set(['vitest', 'tsc', 'eslint']);
/** `npm run <script>` scripts that make a command heavy. `ci` is excluded:
 *  `ci-lock.mjs` already waits for it, and waiting twice would serialize
 *  the CI behind itself. */
const HEAVY_NPM_SCRIPTS = new Set(['test', 'lint', 'type-check']);
/** `check:` scripts that do NOT wait on the lock despite the prefix, because
 *  they read git and proof files only and run no suite. `check:push` is the
 *  owner's own gate before a push; a lane waiting behind a 20-minute suite for
 *  it only delays the push. Every other `check:*` script stays heavy. */
const LIGHT_CHECK_SCRIPTS = new Set(['check:push']);

/**
 * True when this command is heavy enough to wait for the CI lock. Only the
 * PROGRAM of each segment counts, read by `shellProgramPosition.ts` — the same
 * reading stop check S1 uses: `rg -n vitest src` and `git commit -m "run
 * vitest"` read the word without running the gate, and a read-only search that
 * waits on a build lock is worse than the clash it prevents.
 */
export function isHeavyShellCommand(command: string): boolean {
  for (const { program, args } of segmentPrograms(command)) {
    if (HEAVY_PROGRAMS.has(program)) return true;
    if (program !== 'npm') continue;
    // `npm run <script>`, and its shorthand `npm <script>`.
    const script = args[0] === 'run' ? args[1] : args[0];
    if (
      script &&
      (HEAVY_NPM_SCRIPTS.has(script) ||
        (script.startsWith('check:') && !LIGHT_CHECK_SCRIPTS.has(script)))
    )
      return true;
  }
  return false;
}

/** The lock path, as `scripts/ci-lock.mjs` resolves it. */
function ciLockPathFrom(env: NodeJS.ProcessEnv): string {
  return env.FORGE_CI_LOCK_PATH || join(tmpdir(), 'forge-ci.lock');
}

/** Whether this call must wait at all: heavy, not already inside a lock-holding
 *  parent, and not on GitHub Actions (one job per runner there). The parent
 *  check reads the same env `skipReason()` reads in `scripts/ci-lock.mjs`. */
export function shouldWaitForCiLock(command: string, env: NodeJS.ProcessEnv): boolean {
  if (!isHeavyShellCommand(command)) return false;
  if (env.FORGE_CI_LOCK_HELD) return false;
  if (env.GITHUB_ACTIONS === 'true') return false;
  return true;
}

/** The lock record, null when there is no lock, or 'unreadable'. */
export function readCiLockFile(path: string): CiLockRecord | null | 'unreadable' {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    return 'unreadable';
  }
  const parsed = parseJson(text);
  if (!parsed.ok || !isJsonObject(parsed.value)) return 'unreadable';
  const lock = parsed.value as CiLockRecord;
  return typeof lock.token === 'string' ? lock : 'unreadable';
}

/**
 * True while the recorded holder may still be running: its pid or child pid is
 * alive, and a pid that is alive but whose recorded process start time no
 * longer matches is a recycled pid — the wrapper that wrote the record is gone
 * and only a still-running child keeps the lock.
 */
export async function ciLockHolderIsLive(
  lock: CiLockRecord,
  probe: CiLockProbe = {},
): Promise<boolean> {
  const isAlive = probe.isAlive ?? isProcessAlive;
  const startMs = probe.processStartMsAsync ?? osProcessStartMsAsync;
  const pid = typeof lock.pid === 'number' ? lock.pid : undefined;
  const childPid = typeof lock.childPid === 'number' ? lock.childPid : undefined;
  // The child's number is recycled too: a dead run's childPid once belonged to
  // the shell that started the next run, which then waited on itself forever.
  const childAlive =
    childPid !== undefined &&
    isAlive(childPid) &&
    !(await startTimeMoved(childPid, lock.childStartedAt, startMs));
  if (pid === undefined || !isAlive(pid)) return childAlive;
  // Recycled pid: the writer is gone; only a live child still holds it.
  if (await startTimeMoved(pid, lock.startedAt, startMs)) return childAlive;
  return true;
}

/** True when `pid`'s OS start time is readable and differs from the recorded
 *  one: some other process took the number. Unrecorded or unreadable is false. */
async function startTimeMoved(
  pid: number,
  recorded: number | null | undefined,
  startMs: (pid: number) => Promise<number | undefined>,
): Promise<boolean> {
  if (typeof recorded !== 'number' || recorded <= 0) return false;
  const live = await startMs(pid);
  return live !== undefined && Math.abs(live - recorded) > START_TIME_TOLERANCE_MS;
}

function describeCiLockHolder(lock: CiLockRecord): string {
  return `pid ${lock.pid ?? '?'} ("${lock.command ?? 'unknown command'}" in ${lock.cwd ?? 'an unknown folder'})`;
}

/** What a caller configures about the wait itself. No injected seams here:
 *  `DepsBagSize` counts bags on purpose, and a caller should not have to read
 *  eight fields to find the two it cares about. */
export interface CiWaitOptions {
  lockPath?: string | undefined;
  signal?: AbortSignal | undefined;
  waitLimitMs?: number;
  pollMs?: number;
}

/** The seams a test replaces: process liveness, the OS start-time read, the
 *  clock, and where the notice goes. Kept apart from `CiWaitOptions` so a
 *  production caller passes none and a test names only what it fakes. */
export interface CiLockProbe {
  isAlive?: (pid: number) => boolean;
  processStartMsAsync?: (pid: number) => Promise<number | undefined>;
  now?: () => number;
  log?: (line: string) => void;
}

/** Wait for a live holder to release the lock. Resolves once the lock is free
 *  (or was never held); throws when the wait limit passes — the call is then
 *  refused, naming `wait-ci-free.mjs` and the holder. An unreadable lock file
 *  proceeds with one logged line. The wait's own timer ends with the signal.
 *  `waited` says whether a LIVE holder ever held the lock: `waitedMs` alone
 *  cannot, because reading the (absent) lock file already costs a millisecond. */
export async function waitForCiLock(
  options: CiWaitOptions = {},
  probe: CiLockProbe = {},
): Promise<{ waitedMs: number; waited: boolean }> {
  const lockPath = options.lockPath ?? ciLockPathFrom(process.env);
  const waitLimitMs = options.waitLimitMs ?? CI_LOCK_WAIT_LIMIT_MS;
  const pollMs = options.pollMs ?? CI_LOCK_POLL_MS;
  const now = probe.now ?? Date.now;
  const log = probe.log ?? ((line: string) => getLogger().info(line));
  const begun = now();
  let announced = false;
  for (;;) {
    options.signal?.throwIfAborted();
    const lock = readCiLockFile(lockPath);
    if (lock === null) return { waitedMs: now() - begun, waited: announced };
    if (lock === 'unreadable') {
      log('ci-wait: the CI lock file is unreadable; running without the wait.');
      return { waitedMs: now() - begun, waited: announced };
    }
    if (!(await ciLockHolderIsLive(lock, probe)))
      return { waitedMs: now() - begun, waited: announced };
    if (!announced) {
      log(`ci-wait: waiting for the CI lock held by ${describeCiLockHolder(lock)}.`);
      announced = true;
    }
    if (now() - begun >= waitLimitMs) {
      throw new Error(
        `shell: waited ${Math.round(waitLimitMs / 60_000)} min for the CI lock; it is still held by ` +
          `${describeCiLockHolder(lock)}. The command did not run. Run ` +
          '"node resources/skills/lane-ci-gate/scripts/wait-ci-free.mjs" first, or wait for the ' +
          'holder to finish and run the command again.',
      );
    }
    await sleepOrThrow(pollMs, options.signal, () => {
      const error = new Error(
        'shell: the turn was cancelled while waiting for the CI lock; nothing ran.',
      );
      return error;
    });
  }
}

/** The outcome of the pre-run CI-lock step, shared by the foreground and
 *  background paths (plan Part 2). */
export interface CiWaitPlan {
  needsCiWait: boolean;
  /** The background spawn: the wrapper while a wait is owned, otherwise the
   *  resolved command untouched. */
  backgroundResolved: { command: string; args: string[] };
  /** The environment the wrapper needs; only when a wait was owned. */
  ciWaitEnv: Record<string, string> | undefined;
  /** A foreground note; only when a live holder actually held the lock. */
  waitNote: string | undefined;
}

/** The one line a foreground wait adds to the tool result. Called only when a
 *  live holder held the lock, and never allowed to print "waited 0 s": a wait
 *  that rounds below a second still says one (BL-101). */
export function ciWaitNote(waitedMs: number): string {
  return `waited ${Math.max(1, Math.round(waitedMs / 1000))} s for the CI lock.`;
}

/** Decide whether this command is heavy, then wait in place (foreground) or
 *  build the wrapper that owns the wait (background). The command's own kill
 *  timer travels only when the caller named one, so waiting never eats into
 *  it: the wrapper enforces it AFTER the wait. `wait` and `probe` reach
 *  `waitForCiLock` unchanged; a production caller passes neither. */
export async function applyCiWait(params: {
  command: string;
  background: boolean;
  resolved: { command: string; args: string[] };
  timeoutNamed: boolean;
  timeoutMs?: number | undefined;
  ciEnv: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  wait?: CiWaitOptions | undefined;
  probe?: CiLockProbe | undefined;
}): Promise<CiWaitPlan> {
  const needsCiWait = shouldWaitForCiLock(params.command, params.ciEnv);
  if (!needsCiWait) {
    return {
      needsCiWait: false,
      backgroundResolved: params.resolved,
      ciWaitEnv: undefined,
      waitNote: undefined,
    };
  }
  if (params.background) {
    const wrapper = buildCiWaitSpawn({
      command: params.resolved.command,
      args: params.resolved.args,
      // Only when the caller named one.
      ...(params.timeoutNamed ? { timeoutMs: params.timeoutMs } : {}),
    });
    return {
      needsCiWait: true,
      backgroundResolved: { command: wrapper.command, args: wrapper.args },
      ciWaitEnv: wrapper.env,
      waitNote: undefined,
    };
  }
  const wait = await waitForCiLock(
    {
      lockPath: ciLockPathFrom(params.ciEnv),
      signal: params.signal,
      ...params.wait,
    },
    params.probe ?? {},
  );
  return {
    needsCiWait: true,
    backgroundResolved: params.resolved,
    ciWaitEnv: undefined,
    waitNote: wait.waited ? ciWaitNote(wait.waitedMs) : undefined,
  };
}

/** What the background wrapper is handed through its environment. */
export interface CiWaitPayload {
  /** The resolved command the wrapper spawns once the lock is free. */
  command: string;
  /** The resolved args (shell flags and the command text). */
  args: string[];
  /** The command's own kill timer, enforced AFTER the wait, so waiting never
   *  eats into it (plan Part 2). */
  timeoutMs?: number | undefined;
  /** The wait bound; absent means the 45-minute mirror of `WAIT_LIMIT_MS`. */
  limitMs?: number;
  /** The poll interval; absent means the 5-second mirror of `POLL_MS`. */
  pollMs?: number;
}

export interface CiWaitSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Build the background job that waits for the lock and then spawns the
 *  command. The job id comes back at once; the wrapper owns the wait, and a
 *  stop before the spawn kills it without ever starting the command. */
export function buildCiWaitSpawn(payload: CiWaitPayload): CiWaitSpawn {
  return {
    command: process.execPath,
    args: ['-e', CI_WAIT_WRAPPER_SOURCE],
    // In the extension host `process.execPath` is Electron, and `node -e` only
    // runs under it when that flag is set. The host env happens to carry it
    // today, and the tests run under plain node, so neither would notice it
    // missing: set it, as `deferredStop.ts` does for the same spawn.
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      FORGE_CI_WAIT_PAYLOAD: JSON.stringify(payload),
    },
  };
}
