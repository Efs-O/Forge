import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { powershellScratch, type PowershellScratch } from './powershellScratchDir';
import { KEEPER_SCRIPT } from './windowsJobKeeperScript';
import { getLogger } from './logger';
import { describeError } from './describeError';
import { errorCode } from './errorCode';

/** Keeps stoppable child trees in Windows job objects; parent traversal alone
 * misses MSYS2 forked descendants. Warm the keeper before spawning to prevent
 * early children escaping assignment. `kill` terminates survivors; `release`
 * preserves detached children. Keep the job open through `taskkill /T`, then
 * close it. If PowerShell or assignment fails, retain the prior taskkill path.
 */

const log = getLogger();

/** Whether a write to the keeper failed only because its stdin is already
 *  closed — the normal shape of a keeper that has just exited or been quit. */
function isClosedStreamError(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'EPIPE' ||
    code === 'ENOTCONN' ||
    code === 'ERR_STREAM_DESTROYED' ||
    code === 'ERR_STREAM_WRITE_AFTER_END' ||
    code === 'ERR_STREAM_ALREADY_FINISHED'
  );
}

/**
 * Test and diagnostic seam: point it at a JS file and that file becomes the
 * keeper, so the protocol is testable on Linux and macOS, where GitHub CI runs.
 */
const KEEPER_COMMAND_ENV = 'FORGE_JOB_KEEPER_CMD';

/** Whether this platform has a keeper to start at all. */
function keeperLaunchable(): boolean {
  return process.env[KEEPER_COMMAND_ENV] !== undefined || process.platform === 'win32';
}

const POWERSHELL_FLAGS = ['-NoLogo', '-NoProfile', '-NonInteractive'];

/** The keeper script, next to the folder the keeper compiles into. Returns
 *  nothing when the folder or the write failed, and the caller falls back to
 *  putting the script on the command line. */
function writeKeeperScript(dir: string): string | undefined {
  const file = path.join(dir, 'keeper.ps1');
  try {
    // Windows PowerShell 5.1 reads a `.ps1` as ANSI unless it carries a BOM.
    fs.writeFileSync(file, `\uFEFF${KEEPER_SCRIPT}`, 'utf8');
    return file;
  } catch {
    return undefined;
  }
}

/**
 * How to start the keeper.
 *
 * `-File` and `-EncodedCommand` are the same script at wildly different cost:
 * `spawn()` of `powershell.exe
 * -EncodedCommand <base64>` does not return for about 830 ms — and the payload
 * size is irrelevant, an eight-character command costs the same — while the same
 * script handed over as `-File <path>` returns in 13 ms. `protectProcessTree`
 * runs on the extension host's thread, so use `-File` to avoid stalling the
 * first background command. (see d505b026)
 */
function keeperInvocation(scratchDir: string | undefined): { file: string; args: string[] } {
  const script = scratchDir ? writeKeeperScript(scratchDir) : undefined;
  if (script) return { file: 'powershell.exe', args: [...POWERSHELL_FLAGS, '-File', script] };
  return {
    file: 'powershell.exe',
    args: [
      ...POWERSHELL_FLAGS,
      '-EncodedCommand',
      Buffer.from(KEEPER_SCRIPT, 'utf16le').toString('base64'),
    ],
  };
}

/** PowerShell's `Add-Type` compiles the shim and leaves its sources, its
 *  command-line file and the compiled assembly in the process temp folder: five
 *  files per keeper, named like `cug3etsd.0.cs`. Left in the system temp they
 *  pile up there for the life of the machine, and they trip the test suite's
 *  temp guard — `StopExecutionNote.test.ts` failed on exactly those names. So
 *  the keeper compiles into a folder of its own under `~/.forge/job-keeper/`,
 *  in the spirit of `~/.forge/tool-usage/`: `powershellScratchDir` owns that
 *  folder and the day-old pruning. The folder is removed when the keeper exits
 *  — while it runs, the assembly inside is loaded and locked. */
/** A scratch folder Forge could not remove: the same dynamic-import shape as
 *  `reportKeeperProblem`, so the cause is named without this module's graph
 *  gaining a logger dependency it cannot always satisfy. */
function reportScratchProblem(message: string): void {
  void import('./logger')
    .then(({ getLogger }) => getLogger().warn(`[ps-scratch] ${message}`))
    .catch(() => {
      /* No channel and no report; the folder is the next start's to prune. */
    });
}

function keeperScratch(): PowershellScratch {
  return powershellScratch('job-keeper', os.homedir(), reportScratchProblem);
}

const jobs = new Map<number, string>();
/** A stop has begun for this pid: the token is spent, so the child's own exit
 *  event can no longer release the job, and the keeper still holds it, because
 *  closing it now would kill the parent `taskkill /T` is about to walk. */
const stopping = new Map<number, string>();
// Windows job keeper: one keeper process per host, shared by every chat's background jobs.
let keeper: ChildProcess | undefined;
// Windows job keeper: token counter for that one keeper process.
let nextToken = 1;
// Windows job keeper: events that one keeper process has already reported back.
let reported = 0;
// one-per-host: readiness belongs to the keeper process, not to any chat.
/** Whether the current keeper has printed `ready`, which is the only way to
 *  know a job can be created right now. Reset with every keeper. */
let keeperReady = false;
/** Callers waiting for the current keeper to become ready. */
const warmWaiters = new Set<() => void>();

/** How long the keeper stays up with nothing left to hold: long enough to cover
 *  two commands in a row, short enough that a window not running background
 *  work does not carry the ~75 MB PowerShell process forever. Measured here: a
 *  keeper with one job holds a 75 MB working set. */
const KEEPER_IDLE_MS = 120_000;
/** Test seam: the same timer with a short window, so the retire path is covered. */
function keeperIdleMs(): number {
  const override = Number(process.env.FORGE_JOB_KEEPER_IDLE_MS);
  return Number.isFinite(override) && override > 0 ? override : KEEPER_IDLE_MS;
}
// Windows job keeper: idle timer that retires that one keeper process.
let idleTimer: ReturnType<typeof setTimeout> | undefined;

/** The keeper's reports are the only evidence a job was never created. */
function reportKeeperProblem(line: string): void {
  if (reported >= 5) return;
  reported += 1;
  const text = line.trim().slice(0, 240);
  if (!text) return;
  if (!text.startsWith('err')) return; // the keeper's own echo, not a problem
  void import('./logger')
    .then(({ getLogger }) => getLogger().warn(`[windows-job] keeper ${text}`))
    .catch(() => {
      /* No channel and no report: the kill still had its taskkill fallback. */
    });
}

/** Retire the keeper once nothing is protected any more, so an idle window
 *  pays nothing for this. A later command starts a fresh one.
 *
 *  A pid in `stopping` counts as protected: `beginTreeStop` spends the token and
 *  deliberately leaves the job open, so retiring here could send `quit` while
 *  `taskkill /T` is still walking the tree. The keeper's `ReleaseAll` clears the
 *  kill flag before it closes each job, so the survivors this module exists to
 *  catch are let go — measured shape: an idle timer armed by an earlier release
 *  firing inside a later stop.
 *
 *  And when something is still held, the check is re-armed rather than dropped:
 *  this is the only timer, so a keeper whose one timer fired while a job was
 *  live would never retire and would hold its ~75 MB for the whole window. */
function scheduleIdleShutdown(): void {
  if (idleTimer) clearTimeout(idleTimer);
  if (!keeper) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (jobs.size === 0 && stopping.size === 0) shutdownJobKeeper();
    else scheduleIdleShutdown();
  }, keeperIdleMs());
  idleTimer.unref?.();
}

/** Drop output from a replaced keeper; its stale `ready` must not mark the new
 *  process ready before it finishes compiling. */
function handleKeeperLine(from: ChildProcess, line: string): void {
  if (keeper !== from) return;
  if (line.trim() !== 'ready') {
    forgetRefusedJob(line);
    reportKeeperProblem(line);
    return;
  }
  keeperReady = true;
  for (const settle of [...warmWaiters]) settle();
}

/** The keeper's refusal of a job — `err <token> create=|limit=|open=|assign=<code>`
 *  — means the job handle was closed and the token never stored (BL-104), so
 *  every later `kill`/`release` for it finds nothing. The host bookkeeping has
 *  to match: the pid stops being protected, `beginTreeStop` refuses it, and
 *  `finishStoppedTree`'s true keeps meaning a job really exists. The lines
 *  without a token (`err protocol …`, `err job <Exception>`) protect nothing. */
function forgetRefusedJob(line: string): void {
  const match = /^err (\S+) (?:create|limit|open|assign)=/.exec(line.trim());
  if (!match) return;
  const token = match[1];
  let found = false;
  for (const [pid, held] of jobs) {
    if (held === token) {
      jobs.delete(pid);
      found = true;
      break;
    }
  }
  for (const [pid, held] of stopping) {
    if (held === token) {
      stopping.delete(pid);
      found = true;
      break;
    }
  }
  if (!found) return;
  // The refusal may have landed while a stop was in flight: `beginTreeStop`
  // cleared the idle timer, and `finishStoppedTree` will not find the token to
  // re-arm it, so the keeper would hold its ~75 MB for the whole window. The
  // check re-arms itself while anything is still held, and retires only once
  // both maps are empty — a stop in flight for another pid is safe.
  scheduleIdleShutdown();
}

function ensureKeeper(): ChildProcess | undefined {
  // A keeper whose stdin has ended was told to quit: it is still the recorded
  // child until its `exit` event lands, and writing to it now loses that command
  // — the job is registered, but the keeper never hears about it. Spawn afresh
  // instead of waiting for the event to arrive.
  if (keeper && keeper.stdin && !keeper.stdin.destroyed && !keeper.stdin.writableEnded) {
    return keeper;
  }
  if (!keeperLaunchable()) return undefined;
  let child: ChildProcess;
  const keeperTemp = keeperScratch();
  const command = process.env[KEEPER_COMMAND_ENV]
    ? { file: process.execPath, args: [process.env[KEEPER_COMMAND_ENV]] }
    : keeperInvocation(keeperTemp.dir);
  try {
    child = spawn(command.file, command.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      shell: false,
      env: { ...process.env, ...keeperTemp.env },
    });
  } catch {
    keeperTemp.dispose();
    return undefined;
  }
  keeper = child;
  keeperReady = false;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  child.stdin?.on('error', () => {
    /* EPIPE after the keeper died: the next protect() starts a fresh one. */
  });
  child.stdout?.setEncoding('utf8');
  let pending = '';
  child.stdout?.on('data', (chunk: string) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) handleKeeperLine(child, line);
  });
  const forget = (): void => {
    // The keeper is out, so the assembly it had loaded is unlocked and its
    // compile folder can go. Idempotent, because both `error` and `exit` land.
    keeperTemp.dispose();
    if (keeper !== child) return;
    keeper = undefined;
    keeperReady = false;
    // Nobody is waiting on a keeper that is gone; the next protect() starts one.
    for (const settle of [...warmWaiters]) settle();
    // The handles died with the keeper, so these pids have no job to close.
    jobs.clear();
    stopping.clear();
  };
  child.once('error', forget);
  child.once('exit', forget);
  // Never hold the extension host open for a helper that only holds handles.
  child.unref();
  // Arm the idle check now, not at the first release: a keeper that is warmed
  // and then never given a job would otherwise hold its ~75 MB for the whole
  // window, because only a finish or a release used to arm the check. A job that
  // arrives later keeps it alive — the check re-arms while anything is held.
  scheduleIdleShutdown();
  return child;
}

function send(keeperProcess: ChildProcess, line: string): void {
  try {
    keeperProcess.stdin?.write(`${line}\n`);
  } catch (error) {
    // The keeper is gone; forget() has already cleared the map, so a lost line
    // costs nothing. Anything else is a keeper we cannot talk to.
    if (isClosedStreamError(error)) return;
    log.warn(`[windows-job] lost keeper command "${line}": ${describeError(error)}`);
  }
}

/** How long a caller will wait for a cold keeper before spawning anyway. The
 *  cold start measured here is 274 ms (PowerShell 126 ms plus the C# compile),
 *  so this ceiling is a broken-keeper guard, not a normal path. */
const KEEPER_WARM_CEILING_MS = 3_000;

/**
 * Ask for the job-keeping helper and resolve once it can actually create a job.
 *
 * Await this before spawning a stoppable command: the helper's first compile
 * can outlast the command's first fork, leaving its children outside the job.
 *
 * It never blocks a command indefinitely: past `KEEPER_WARM_CEILING_MS` it
 * resolves anyway, and the stop keeps its `taskkill` fallback.
 */
export async function warmWindowsJobKeeper(): Promise<void> {
  if (!keeperLaunchable()) return;
  const target = ensureKeeper();
  if (!target || keeperReady) return;
  await new Promise<void>((resolve) => {
    const settle = (): void => {
      clearTimeout(ceiling);
      warmWaiters.delete(settle);
      resolve();
    };
    const ceiling = setTimeout(settle, KEEPER_WARM_CEILING_MS);
    ceiling.unref?.();
    warmWaiters.add(settle);
  });
}

/**
 * Put a freshly spawned child in its own killable job. Fire-and-forget on
 * purpose: no spawn path may wait on the keeper, and a job that never arrives
 * costs only the fallback `taskkill` already provides.
 */
export function protectProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (pid === undefined || jobs.has(pid)) return;
  if (!keeperLaunchable()) return;
  // A child that is already gone — a stubbed spawn in a test, a command that
  // failed to start — needs no job, and asking for one would start a PowerShell
  // to be told the pid is not there. EPERM means it is there and merely not
  // ours to signal, so only ESRCH declines.
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return;
  }
  const target = ensureKeeper();
  if (!target) return;
  const token = String(nextToken++);
  jobs.set(pid, token);
  send(target, `job ${token} ${pid}`);
  // The command finished by itself: whatever it left behind is its own business
  // again, exactly as before this module. A stop spends the token first, in
  // `beginTreeStop`, so this release never runs for a stopped command.
  const release = (): void => releaseProtectedTree(pid);
  proc.once('exit', release);
  proc.once('error', release);
}

/** First half of a stop: spend the token, so the child's own `exit` event can
 *  no longer release the job, and leave the job OPEN. The caller runs
 *  `taskkill /T /F` next and that walk starts from the recorded parent; closing
 *  the job here terminates that parent instantly, and the grandchildren whose
 *  forker already exited are unreachable by parent link — the exact bug this
 *  module was written for. */
export function beginTreeStop(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  const token = jobs.get(pid);
  if (token === undefined) return false;
  jobs.delete(pid);
  stopping.set(pid, token);
  // Nothing may retire the keeper mid-stop: `jobs` is empty for the whole span
  // between the two halves, and an idle timer armed by an earlier release can
  // fire inside it. `finishStoppedTree` re-arms the check — or, when the keeper
  // refuses the job while the stop is in flight, `forgetRefusedJob` re-arms it.
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  return true;
}

/** Second half: close the job with the kill flag set, so whatever the tree walk
 *  could not reach dies with it. False when there is nothing to close — no job,
 *  or a keeper that died and took the handles with it. */
export function finishStoppedTree(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  const token = stopping.get(pid);
  if (token === undefined) return false;
  stopping.delete(pid);
  const target = keeper;
  if (target) send(target, `kill ${token}`);
  scheduleIdleShutdown();
  return true;
}

/** Both halves in one call, for a caller that kills with no tree walk of its
 *  own and so has no live parent to lose. */
export function sweepProtectedTree(pid: number | undefined): boolean {
  if (!beginTreeStop(pid)) return false;
  finishStoppedTree(pid);
  return true;
}

/** Normal-exit semantics: drop the kill flag, then close. */
export function releaseProtectedTree(pid: number | undefined): void {
  if (pid === undefined) return;
  const token = jobs.get(pid);
  if (token === undefined) return;
  jobs.delete(pid);
  const target = keeper;
  if (target) send(target, `release ${token}`);
  scheduleIdleShutdown();
}

/** Release every job and let the keeper exit. Used on shutdown, by tests, and
 *  by the idle timer once nothing is protected. */
export function shutdownJobKeeper(): void {
  const target = keeper;
  jobs.clear();
  stopping.clear();
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  if (!target) return;
  send(target, 'quit');
  try {
    target.stdin?.end();
  } catch (error) {
    // Closing a stdin the keeper already closed cannot fail the quit; the process
    // is being retired either way.
    if (isClosedStreamError(error)) return;
    log.warn(`[windows-job] could not close the keeper stdin: ${describeError(error)}`);
  }
}

/** Whether the current keeper can create a job right now. Test seam. */
export function keeperIsReady(): boolean {
  return keeperReady;
}

/** Every pid this module still has a job handle for, stopping included, so a
 *  test that leaves a half-stop behind can still close it out. Test seam. */
export function protectedPids(): number[] {
  return [...new Set([...jobs.keys(), ...stopping.keys()])];
}
