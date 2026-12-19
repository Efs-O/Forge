import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { windowsFileHolders, windowsFileHoldersAsync } from './windowsFileHolders';
import { errorCode } from './errorCode';

export interface DelayedWriteReport {
  elapsedMs: number;
  retries: number;
  holders: string | undefined;
}

export interface ExpectedFileState {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface AtomicWriteOptions {
  /** Refuse the replace if the target no longer matches this stat (edit tools). */
  expected?: ExpectedFileState | null;
  /** Permission bits for the new file, e.g. 0o600 for tokens; POSIX only. */
  mode?: number;
  /** Total retry window for a contended rename. Both writers — the synchronous
   *  one and the async one — keep the 2.5 s budget unless a caller opts into
   *  another. A caller that only needs to prove the write can fail (a test)
   *  asks for a short window instead of paying the whole 2.5 s. */
  retryBudgetMs?: number;
}

export interface AsyncAtomicWriteOptions extends AtomicWriteOptions {
  /** Cancels a pending retry wait and removes the attempt's temporary file. */
  signal?: AbortSignal;
  onDelayedSuccess?: (report: DelayedWriteReport) => void;
}

function fileState(stat: fs.Stats): ExpectedFileState {
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

/**
 * The `expected` stat guard refused the replace: someone else wrote the target
 * while the caller held its old copy. A typed error, not a plain `Error`, so a
 * caller that must retry later (a batch repair pass) can tell this from a disk
 * error without matching on the text.
 */
export class FileChangedError extends Error {
  /** The destination that no longer matches the expected stat. */
  readonly path: string;
  constructor(target: string) {
    super(`File changed while Forge was writing it: ${target}`);
    this.name = 'FileChangedError';
    this.path = target;
  }
}

function assertUnchanged(target: string, expected: ExpectedFileState | null): void {
  if (expected === null) {
    if (fs.existsSync(target)) {
      throw new FileChangedError(target);
    }
    return;
  }
  const current = fileState(fs.statSync(target));
  if (
    current.size !== expected.size ||
    current.mtimeMs !== expected.mtimeMs ||
    current.ctimeMs !== expected.ctimeMs
  ) {
    throw new FileChangedError(target);
  }
}

/** An unguessable sibling, created with `wx`, so a link planted at a
 *  predictable name cannot redirect the write. */
function temporaryPathFor(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.forge-${randomUUID()}.tmp`);
}

/**
 * Write `content` to a new file and flush it to disk through the same
 * writable handle. Windows' FlushFileBuffers needs write access: an fsync on a
 * handle reopened read-only fails with EPERM, and swallowing that left every
 * write unflushed — after a power loss NTFS kept the renamed file's size but
 * not its data, and an open conversation came back as all NUL bytes.
 */
function writeAndSync(file: string, content: string | Buffer, mode: number | undefined): void {
  const handle = fs.openSync(file, 'wx', mode);
  try {
    fs.writeFileSync(handle, content);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

async function writeAndSyncAsync(
  file: string,
  content: string | Buffer,
  mode: number | undefined,
): Promise<void> {
  const handle = await fs.promises.open(file, 'wx', mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** POSIX: flush the directory entry the rename created. Windows has no equivalent. */
function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const handle = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Error codes a Windows rename over a file another handle still has open can
 * raise transiently (the writer's own reader, an indexer, antivirus). On
 * Linux/macOS rename is unconditional, so these are retried everywhere but only
 * ever fire on Windows.
 */
const CONTENDED = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** Is this errno one of the transient rename-contention codes this module retries? */
function isContended(error: unknown): boolean {
  return CONTENDED.has(errorCode(error) ?? '');
}

/**
 * The error a spent rename budget surfaces, instead of the bare errno.
 *
 * A typed error, not a plain `Error` with `.code`: `EPERM` is what a genuine
 * permission problem raises too, so a caller that wants to answer "another
 * process has this file, send your call again in a few seconds" cannot tell the
 * two apart from the errno or the text. `holders` is the process list the
 * Restart Manager probe found, when it found one.
 */
export class FileContendedError extends Error {
  /** The errno the rename gave up on (`EPERM`, `EBUSY`, `EACCES`). */
  readonly code: string;
  /** The destination the rename could not replace. */
  readonly path: string;
  /** The processes that had it open, or undefined when the probe named none. */
  readonly holders: string | undefined;
  constructor(message: string, target: string, holders: string | undefined, code: string) {
    super(message);
    this.name = 'FileContendedError';
    this.code = code;
    this.path = target;
    this.holders = holders;
  }
}

function contentionGiveUpError(
  target: string,
  cause: unknown,
  budgetMs: number = RENAME_BUDGET_MS,
  activity: string = `rename onto ${target}`,
): FileContendedError {
  const code = errorCode(cause) ?? 'EPERM';
  // The errno's own sentence stays at the front, because `AtomicWrite.test.ts` and
  // any caller that matches on the text expect `operation not permitted` to be
  // there, and an agent that read only the guidance would lose what the OS said.
  const original =
    cause instanceof Error && cause.message ? cause.message : `${code}: operation not permitted`;
  const holders = windowsFileHolders(target);
  return new FileContendedError(
    `${original} — ${activity} was retried for ${budgetMs} ms and gave up; ${
      holders ? `held by ${holders}` : 'holder not identified'
    }. ` +
      'Most likely another process — an editor, watcher, a running script or antivirus — still ' +
      'has the destination open. Ask the user to wait a few seconds and try again, save under a ' +
      'new name and move it later, or close whatever has the file open. EACCES can also be a ' +
      'read-only file or an ACL. Tell the user which file you could not change. The destination is unchanged.',
    target,
    holders,
    code,
  );
}
/** Maximum time spent retrying a contended rename. */
export const RENAME_BUDGET_MS = 2_500;
/** Agent file writes can wait without blocking the extension host. */
export const ASYNC_RENAME_BUDGET_MS = 30_000;
const RENAME_BASE_BACKOFF_MS = 25;
const RENAME_MAX_BACKOFF_MS = 250;
const LONG_RENAME_MAX_BACKOFF_MS = 2_000;

/** Long retry policy owned here so only agent file saves opt into it. */
export function agentWriteOptions(
  signal?: AbortSignal,
  extra: AtomicWriteOptions = {},
  onDelayedSuccess?: (report: DelayedWriteReport) => void,
): AsyncAtomicWriteOptions {
  return {
    ...extra,
    ...(onDelayedSuccess ? { onDelayedSuccess } : {}),
    ...(signal ? { signal } : {}),
    retryBudgetMs: ASYNC_RENAME_BUDGET_MS,
  };
}

export function delayedWriteNote(report: DelayedWriteReport): string {
  return `Note: Windows blocked the save for ${report.elapsedMs} ms (${report.retries} retries); held by ${report.holders ?? 'holder not identified'}.`;
}

/**
 * Told when a rename had to wait for another process. This module stays free
 * of `vscode`, so the extension wires the listener to its log at activation.
 * The Output log then shows whether contention stalls the host in practice,
 * which decides whether an async write is worth it.
 */
// low-level log hook: every writer reaches it; threading a logger through each write
// call is the several-call-sites context object CLAUDE.md § File Size Limit warns against.
let contentionListener: ((message: string) => void) | undefined;

export function setRenameContentionListener(
  listener: ((message: string) => void) | undefined,
): void {
  contentionListener = listener;
}

/**
 * Synchronous sleep. `writeFileAtomicSync` is sync, so a Promise/setTimeout
 * backoff is unavailable; `Atomics.wait` blocks the current thread for the
 * given milliseconds without spinning.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The retry policy both rename loops share: the delay before the next attempt,
 * or undefined when `error` must be surfaced (not contention, or the budget is
 * spent). A genuine permission problem is never swallowed.
 */
function retryDelay(
  error: unknown,
  target: string,
  elapsed: number,
  attempt: number,
  budgetMs: number = RENAME_BUDGET_MS,
  activity: string = `rename onto ${target}`,
): number | undefined {
  if (!CONTENDED.has(errorCode(error) ?? '')) return undefined;
  if (elapsed >= budgetMs) {
    contentionListener?.(
      `[atomicWrite] ${activity} still blocked after ${elapsed} ms (${attempt} retries); giving up`,
    );
    return undefined;
  }
  const maxBackoffMs =
    budgetMs > RENAME_BUDGET_MS ? LONG_RENAME_MAX_BACKOFF_MS : RENAME_MAX_BACKOFF_MS;
  return Math.min(maxBackoffMs, RENAME_BASE_BACKOFF_MS * 2 ** attempt, budgetMs - elapsed);
}

function reportContended(
  target: string,
  elapsed: number,
  attempt: number,
  activity: string = `rename onto ${target}`,
): void {
  if (attempt > 0)
    contentionListener?.(
      `[atomicWrite] ${activity} was blocked for ${elapsed} ms (${attempt} retries) before it succeeded`,
    );
}

/**
 * Run one file operation against `target`, retrying the transient Windows
 * EPERM/EBUSY/EACCES a concurrent reader raises while it briefly still has the
 * file open. One loop for every contended file operation - the atomic writer's
 * rename, a plain rename, a delete - so no caller writes a second one. `activity`
 * names what was attempted, so a delete that gives up never talks about a
 * rename, in the message the user reads or in the log line. `now` and `sleep`
 * are injectable so the retry can be tested without holding a real file open
 * across processes; `budgetMs` is the same window the async writer takes.
 */
export function retryContendedSync(
  operation: () => void,
  target: string,
  activity: string,
  now: () => number = Date.now,
  sleep: (ms: number) => void = sleepSync,
  budgetMs: number = RENAME_BUDGET_MS,
): void {
  const startedAt = now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      operation();
      reportContended(target, now() - startedAt, attempt, activity);
      return;
    } catch (error) {
      const delay = retryDelay(error, target, now() - startedAt, attempt, budgetMs, activity);
      if (delay === undefined)
        throw isContended(error) ? contentionGiveUpError(target, error, budgetMs, activity) : error;
      sleep(delay);
    }
  }
}

/**
 * Rename `temporary` over `target`, retrying the transient Windows
 * EPERM/EBUSY/EACCES a concurrent reader raises while it briefly still has the
 * destination open. The synchronous sleep blocks the extension host only
 * while the OS reports transient rename contention. `rename` is injectable so
 * the retry can be tested without holding a real file open across processes.
 * `budgetMs` is the same window the async writer takes: the 2.5 s default, or
 * a shorter one when a caller only needs the write to fail.
 */
export function renameContendedSync(
  temporary: string,
  target: string,
  rename: (from: string, to: string) => void = fs.renameSync,
  now: () => number = Date.now,
  sleep: (ms: number) => void = sleepSync,
  budgetMs: number = RENAME_BUDGET_MS,
): void {
  retryContendedSync(
    () => rename(temporary, target),
    target,
    `rename onto ${target}`,
    now,
    sleep,
    budgetMs,
  );
}

function abortError(): Error {
  const error = new Error('The atomic file write was aborted.');
  error.name = 'AbortError';
  return error;
}

/** Wait without blocking the host; Stop rejects this wait immediately. */
function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Knobs for {@link renameContended}: cancellation, budget and test seams. */
interface RenameContendedOptions {
  /** Cancels a pending retry wait; the call rejects with an `AbortError`. */
  signal?: AbortSignal | undefined;
  /** Total retry window; the module default unless a caller opts into another. */
  budgetMs?: number;
  /** The rename to retry, injectable so a test needs no real contention. */
  rename?: (from: string, to: string) => Promise<void>;
  /** Injectable clock, so the retry math is testable without waiting. */
  now?: () => number;
  /** Injectable wait, so a test can run the ladder without sleeping. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Rename `temporary` over `target` without blocking the host: the async
 * sibling of {@link renameContendedSync}, sharing its `CONTENDED` codes,
 * backoff ladder and give-up error, so no caller writes a second loop.
 * Measured on Node 24 on Windows (2026-12-19): `fs.promises.rename` reports
 * the same EPERM as `fs.renameSync` for every holder shape tried, so the
 * default rename is the async one and never blocks the extension host.
 * `signal` stops the retries; `rename`, `now` and `sleep` are injectable so
 * the loop is testable without holding a real file open across processes.
 */
export async function renameContended(
  temporary: string,
  target: string,
  options: RenameContendedOptions = {},
): Promise<void> {
  const rename: (from: string, to: string) => Promise<void> = options.rename ?? fs.promises.rename;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => waitForRetry(ms, options.signal));
  const budgetMs = options.budgetMs ?? RENAME_BUDGET_MS;
  const startedAt = now();
  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) throw abortError();
    try {
      await rename(temporary, target);
      reportContended(target, now() - startedAt, attempt);
      return;
    } catch (error) {
      if ((error instanceof Error && error.name === 'AbortError') || options.signal?.aborted) {
        throw abortError();
      }
      const delay = retryDelay(error, target, now() - startedAt, attempt, budgetMs);
      if (delay === undefined) {
        throw isContended(error) ? contentionGiveUpError(target, error, budgetMs) : error;
      }
      await sleep(delay);
      attempt += 1;
    }
  }
}

/** Removes the temp file after a failed write, keeping the write's own error. */
function discardTemporary(temporary: string): void {
  try {
    fs.rmSync(temporary, { force: true });
  } catch {
    // Cannot matter: `force` already swallows a temp that is gone, so this is one
    // Windows is still holding. It costs disk space, not correctness — the target
    // was never touched, which is the whole point of the atomic write, and the
    // write's own error still reaches the caller. This module is also bundled into
    // the uninstall CLI, which has no `vscode` module and so no log channel.
  }
}

/** Replace one regular file without exposing a truncate-then-write window.
 *  The one write path for any file that must survive a crash or power loss. */
export function writeFileAtomicSync(
  target: string,
  content: string | Buffer,
  options: AtomicWriteOptions = {},
): void {
  const temporary = temporaryPathFor(target);
  try {
    writeAndSync(temporary, content, options.mode);
    if (options.expected !== undefined) assertUnchanged(target, options.expected);
    // The production fakes are spelled out because the retry window is the
    // sixth positional argument: `rename`, `now` and `sleep` exist so the retry
    // itself is testable, and a caller that wants a shorter window than
    // `RENAME_BUDGET_MS` has to reach them to ask.
    renameContendedSync(
      temporary,
      target,
      fs.renameSync,
      Date.now,
      sleepSync,
      options.retryBudgetMs ?? RENAME_BUDGET_MS,
    );
    syncDirectory(path.dirname(target));
  } catch (error) {
    discardTemporary(temporary);
    throw error;
  }
}

/** {@link writeFileAtomicSync} for async callers; it never blocks the host. */
export async function writeFileAtomic(
  target: string,
  content: string | Buffer,
  options: AsyncAtomicWriteOptions = {},
): Promise<void> {
  const startedAt = Date.now();
  const retryBudgetMs = options.retryBudgetMs ?? RENAME_BUDGET_MS;
  let attempt = 0;
  let holderLookup: Promise<string | undefined> | undefined;
  for (;;) {
    if (options.signal?.aborted) throw abortError();

    const temporary = temporaryPathFor(target);
    try {
      await writeAndSyncAsync(temporary, content, options.mode);
      if (options.expected !== undefined) assertUnchanged(target, options.expected);
      // Measured on Node 24 on Windows (2026-12-19): `fs.promises.rename` reports
      // the same EPERM as `fs.renameSync`. Keep the sync rename here so no
      // `await` yields between `assertUnchanged` and the rename.
      fs.renameSync(temporary, target);
      reportContended(target, Date.now() - startedAt, attempt);
      if (attempt > 0 && options.onDelayedSuccess) {
        const holders = holderLookup ? await holderLookup : undefined;
        options.onDelayedSuccess({ elapsedMs: Date.now() - startedAt, retries: attempt, holders });
      }
      syncDirectory(path.dirname(target));
      return;
    } catch (error) {
      discardTemporary(temporary);
      if ((error instanceof Error && error.name === 'AbortError') || options.signal?.aborted) {
        throw abortError();
      }
      if (!isContended(error)) throw error;

      if (!holderLookup && options.onDelayedSuccess) {
        holderLookup = windowsFileHoldersAsync(target);
      }

      const delay = retryDelay(error, target, Date.now() - startedAt, attempt, retryBudgetMs);
      if (delay === undefined) {
        throw contentionGiveUpError(target, error, retryBudgetMs);
      }
      await waitForRetry(delay, options.signal);
      attempt += 1;
    }
  }
}
