import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { Dirent } from 'fs';
import type { BrowserContext, BrowserContextOptions, BrowserType } from 'playwright-core';
import { z } from 'zod';
import { getPlaywright, type BrowserChannel } from './browserPrimitives';
import { isJsonObject, parseJson } from '../../util/jsonInput';
import { errorCode } from '../../util/errorCode';
import { stopProfileProcesses } from './profileProcesses';

/** Seeds each throwaway Chromium profile with Chromium's own cached blank-password answer on Windows; the cache is channel-specific and stops matching when the password changes. */

/** Chromium's cached blank-password answer, exactly as it writes it. The
 *  int64 timestamp arrives as a STRING; a boolean as a string is not it. */
interface OsPasswordSeed {
  os_password_blank: boolean;
  os_password_last_changed: string;
}

/** Throwaway profiles and the sweep prefix share it. */
const PROFILE_PREFIX = 'forge-browser-';
/** A throwaway profile older than this is a crash leftover, not a live launch. */
const SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Windows lets a just-closed browser hold profile files open for a moment. */
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
/**
 * How long a graceful `context.close()` may take. Past it the browser's own
 * processes are force-stopped, so a hung Chrome cannot hold the profile folder
 * (and the caller) forever.
 */
export const CLOSE_DEADLINE_MS = 8_000;

export interface SeededBrowserDeps {
  chromium: Pick<BrowserType, 'launchPersistentContext'>;
  /** Where throwaway profiles go. */
  tmpDir: string;
  /** Where the per-channel seeds live; null = no seeding (the default off Windows). */
  seedDir: string | null;
  now: () => number;
  /** Force-stops the browser processes launched on this profile dir. */
  stopProfileProcesses: (profileDir: string) => Promise<number>;
}

export interface SeededBrowser {
  context: BrowserContext;
  version: string;
  /** Idempotent: closes the context, keeps its seed, removes the profile dir. */
  close(): Promise<void>;
}

export interface LaunchSeededBrowserOptions {
  channel: BrowserChannel;
  headless: boolean;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Applied to the persistent context, exactly as `newContext` options were. */
  context?: BrowserContextOptions;
}

/**
 * Warn without importing `vscode` at module scope: this module sits in the
 * browser tool graph, which is `vscode`-free on purpose (the smoke bundles
 * `BrowserSessionManager` and runs it under plain node, where `vscode` is not
 * provided) and `util/logger` imports it. Required lazily, so a graph that has
 * no `vscode` still gets the warning — on the console instead of the channel.
 */
function warn(what: string): void {
  try {
    // Proof: lazy CJS require avoids loading vscode at module top (browser graph is vscode-free).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getLogger } = require('../../util/logger') as typeof import('../../util/logger');
    getLogger().warn(what);
  } catch {
    // eslint-disable-next-line no-console -- The channel was the report; this is its fallback.
    console.warn(what);
  }
}

/** The seed root next to the control-server record (`ControlServerRegistry`). */
function defaultSeedDir(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  return localAppData ? path.join(localAppData, 'forge-llm', 'browser-seed') : null;
}

export function defaultSeededBrowserDeps(): SeededBrowserDeps {
  return {
    // Lazy, like `getPlaywright()` itself: playwright-core is 12.8 MB and
    // external, so building deps must not load it for a launch that never runs.
    chromium: getPlaywright().chromium,
    tmpDir: os.tmpdir(),
    seedDir: process.platform === 'win32' ? defaultSeedDir() : null,
    now: Date.now,
    stopProfileProcesses,
  };
}

/**
 * A seed is Chromium's block and nothing else: exactly these two keys, the flag
 * a real boolean, the timestamp all-digits. Anything else — a boolean written
 * as a string, a non-numeric timestamp, an extra key, a truncated file — is
 * treated as no seed, so the launch pays one failure and close re-reads what
 * Chromium actually wrote.
 */
const seedSchema = z.strictObject({
  os_password_blank: z.boolean(),
  os_password_last_changed: z.string().regex(/^\d+$/),
});

function parseSeed(value: unknown): OsPasswordSeed | null {
  const parsed = seedSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Missing, unreadable, unparseable or wrong-shaped all answer `null` = no seed. */
async function readSeedFile(file: string): Promise<OsPasswordSeed | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    // Never written is the normal case; anything else deserves one line, since
    // the launch then pays a sign-in failure it cannot otherwise explain.
    if (errorCode(error) !== 'ENOENT') {
      warn(`seededBrowser: could not read seed ${file}: ${String(error)}`);
    }
    return null;
  }
  const parsed = parseJson(raw);
  if (!parsed.ok) {
    warn(`seededBrowser: seed ${file} is not valid JSON: ${String(parsed.error)}`);
    return null;
  }
  return parseSeed(parsed.value);
}

type CloseOutcome = { kind: 'closed' } | { kind: 'failed'; error: unknown } | { kind: 'timed-out' };

/**
 * `context.close()` raced against a deadline. The timer is cleared on every
 * path, so a close that finishes early leaves nothing pending.
 */
async function closeWithDeadline(
  context: BrowserContext,
  deadlineMs: number,
): Promise<CloseOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<CloseOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed-out' }), deadlineMs);
  });
  const attempt = Promise.resolve()
    .then(() => context.close())
    .then(
      (): CloseOutcome => ({ kind: 'closed' }),
      (error: unknown): CloseOutcome => ({ kind: 'failed', error }),
    );
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the number of processes this stop killed (0 when none was still
 * running), or null when the stop threw. A failed stop is logged, so it never
 * hides the close outcome.
 */
async function forceStop(dir: string, deps: SeededBrowserDeps): Promise<number | null> {
  try {
    return await deps.stopProfileProcesses(dir);
  } catch (err) {
    warn(`seededBrowser: could not force-stop the browser for ${dir}: ${String(err)}`);
    return null;
  }
}

/** Resolves whether the folder is gone. A failure is logged, not thrown: the caller's own result matters more. */
async function removeProfileDir(dir: string, why: string): Promise<boolean> {
  try {
    await fs.rm(dir, RM_OPTIONS);
    return true;
  } catch (err) {
    // Left for the next launch's sweep. A folder that will not go is often a
    // handle a browser process still holds, so it is reported as such.
    warn(`seededBrowser: could not remove throwaway profile ${dir} (${why}): ${String(err)}`);
    return false;
  }
}

/**
 * Keep what Chromium wrote in THIS profile. A profile with no `Local State`
 * (Chromium can close before writing it) or one whose block is not a seed
 * writes nothing — that is not an error, and the next launch pays one failure.
 * A seed equal to the one handed to this launch leaves the file untouched.
 */
async function persistSeed(
  dir: string,
  seedFile: string,
  seedDir: string,
  seedAtLaunch: OsPasswordSeed | null,
): Promise<void> {
  const localState = path.join(dir, 'Local State');
  let raw: string;
  try {
    raw = await fs.readFile(localState, 'utf8');
  } catch {
    // Chromium can close before writing Local State: no file is the normal
    // "nothing to keep" answer, not an error.
    return;
  }
  const parsed = parseJson(raw);
  if (!parsed.ok) {
    warn(`seededBrowser: ${localState} is not valid JSON: ${String(parsed.error)}`);
    return;
  }
  const seed = parseSeed(isJsonObject(parsed.value) ? parsed.value['password_manager'] : null);
  if (!seed) return;
  if (
    seedAtLaunch !== null &&
    seed.os_password_blank === seedAtLaunch.os_password_blank &&
    seed.os_password_last_changed === seedAtLaunch.os_password_last_changed
  ) {
    return;
  }
  try {
    await fs.mkdir(seedDir, { recursive: true });
    // Same folder, then rename: an atomic swap, so a reader never sees a half
    // file and a crash leaves the previous seed in place.
    const temp = path.join(seedDir, `${path.basename(seedFile)}.${process.pid}.tmp`);
    await fs.writeFile(temp, JSON.stringify(seed));
    await fs.rename(temp, seedFile);
  } catch (err) {
    warn(`seededBrowser: could not write seed ${seedFile}: ${String(err)}`);
  }
}

/** Once per process: remove crash-leftover throwaway profiles. */
// once-flag: the throwaway-profile sweep runs once per host, whatever chats use it.
let sweepDone = false;
export function resetSeededBrowserSweepForTest(): void {
  sweepDone = false;
}

async function sweepStaleProfiles(deps: SeededBrowserDeps): Promise<void> {
  if (sweepDone) return;
  sweepDone = true;
  const now = deps.now();
  let entries: Dirent[];
  try {
    entries = await fs.readdir(deps.tmpDir, { withFileTypes: true });
  } catch (err) {
    warn(`seededBrowser: could not list ${deps.tmpDir} to sweep: ${String(err)}`);
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(PROFILE_PREFIX)) continue;
    const dir = path.join(deps.tmpDir, entry.name);
    try {
      const stat = await fs.stat(dir);
      if (now - stat.mtimeMs <= SWEEP_MAX_AGE_MS) continue;
      await fs.rm(dir, RM_OPTIONS);
    } catch (err) {
      // Another user's leftover, or it vanished: nothing to do about either.
      warn(`seededBrowser: sweep left ${dir}: ${String(err)}`);
    }
  }
}

/** Launches a seeded throwaway profile. The caller must close the returned context; its directory is removed before close resolves or a launch failure is rethrown. */
export async function launchSeededBrowser(
  opts: LaunchSeededBrowserOptions,
  deps: SeededBrowserDeps = defaultSeededBrowserDeps(),
): Promise<SeededBrowser> {
  await sweepStaleProfiles(deps);
  const dir = await fs.mkdtemp(path.join(deps.tmpDir, PROFILE_PREFIX));
  const seedFile = deps.seedDir !== null ? path.join(deps.seedDir, `${opts.channel}.json`) : null;

  let seedAtLaunch: OsPasswordSeed | null = null;
  if (seedFile !== null && deps.seedDir !== null) {
    seedAtLaunch = await readSeedFile(seedFile);
    if (seedAtLaunch !== null) {
      // Chromium reads the block back from this file and skips the sign-in
      // attempt, which is the whole point.
      await fs.writeFile(
        path.join(dir, 'Local State'),
        JSON.stringify({ password_manager: seedAtLaunch }),
      );
    }
  }

  let context: BrowserContext;
  try {
    context = await deps.chromium.launchPersistentContext(dir, {
      channel: opts.channel,
      headless: opts.headless,
      args: [...(opts.args ?? [])],
      ...(opts.env ? { env: opts.env } : {}),
      ...opts.context,
    });
  } catch (err) {
    await removeProfileDir(dir, 'launch failed');
    throw err;
  }

  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= (async () => {
      const outcome = await closeWithDeadline(context, CLOSE_DEADLINE_MS);
      // Processes this close killed; null when the force-stop threw.
      let killed: number | null = 0;
      let removed = false;
      try {
        if (outcome.kind !== 'closed') killed = await forceStop(dir, deps);
        // A browser that never finished closing may still be writing Local
        // State, so a timed-out close keeps no seed from it.
        if (outcome.kind !== 'timed-out' && seedFile !== null && deps.seedDir !== null) {
          await persistSeed(dir, seedFile, deps.seedDir, seedAtLaunch);
        }
      } finally {
        removed = await removeProfileDir(dir, 'after close');
      }
      if (outcome.kind === 'failed') throw outcome.error;
      if (outcome.kind === 'timed-out') {
        if (killed === null) {
          const message =
            `seeded browser did not close within ${CLOSE_DEADLINE_MS} ms; ` +
            'its processes could not be force-stopped (see the Forge log)';
          warn(`seededBrowser: ${message} (profile ${dir})`);
          throw new Error(message);
        }
        // A slow close under load is not a failed one: the stop went through,
        // so the caller gets a clean close. Only the warning says what happened.
        const what =
          killed > 0
            ? `its ${killed} ${killed === 1 ? 'process was' : 'processes were'} force-stopped`
            : 'no process of its profile was still running';
        const folder = removed ? '' : '; its profile folder could not be removed';
        warn(
          `seededBrowser: did not close within ${CLOSE_DEADLINE_MS} ms; ${what}${folder} (profile ${dir})`,
        );
      }
    })();
    return closed;
  };

  return {
    context,
    version: context.browser()?.version() ?? 'unknown',
    close,
  };
}
