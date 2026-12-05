/** Runs the Tailscale CLI from one place using argv-only `execFile`. Callers
 * inject the runner and choose commands; this module never builds shell text.
 * Each call is bounded and abortable, tries configured locations on `ENOENT`,
 * and reports one final failure. Tests can inject locations without invoking
 * the user's Tailscale installation.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';
import { errorCode } from '../util/errorCode';

const execFileAsync = promisify(execFile);

/** Where the CLI may be, in the order tried, without the `TAILSCALE_CLI` escape
 *  hatch (added by `tailscaleCandidateLocations` below). The bare name is last
 *  because a machine with Tailscale installed but not on `PATH` still has one of
 *  the three well-known locations. */
const LOCATIONS: string[] = [
  'C:/Program Files/Tailscale/tailscale.exe',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/usr/bin/tailscale',
  'tailscale',
];

/** Every place to try, in order, including the `TAILSCALE_CLI` override. One
 *  list on purpose: the resolver below and the runner must not disagree about
 *  where to look, or a machine finds an install in one place and runs the CLI
 *  from another. */
export function tailscaleCandidateLocations(): string[] {
  return [process.env['TAILSCALE_CLI'], ...LOCATIONS].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
}

/** The first install location that exists on this machine, or null when none of
 *  the known ones does. Read-only: it never runs the CLI, so a command can ask
 *  "is Tailscale even here?" before it shows the owner a command line, and can
 *  show a full path rather than a bare name. `locations` is the list to look
 *  through, for a test that must not read this machine's real install. */
export function findTailscaleInstall(locations?: readonly string[]): string | null {
  for (const location of locations ?? tailscaleCandidateLocations()) {
    // The bare name is a PATH lookup, not a file that can be stat'd, so it is
    // not an answer to "where is it".
    if (!location.includes('/') && !location.includes('\\') && !location.endsWith('.exe')) {
      continue;
    }
    try {
      if (fs.existsSync(location)) return location;
    } catch {
      // Cannot matter: an unreadable path is not an install, so the next candidate
      // is tried and "not found" is reported by the caller if none answers.
    }
  }
  return null;
}

/** One reported failure for "every location failed", so the two commands say the
 *  same thing in the same words and their tests can pin it. */
export const TAILSCALE_NOT_FOUND = 'the Tailscale CLI was not found on this machine';

/** A read (`status --json`, `serve status --json`) is a convenience: it has to
 *  fail fast, because the answer only decides what Forge offers or shows. */
export const TAILSCALE_READ_TIMEOUT_MS = 4_000;
/** A `serve` change talks to the local daemon and applies tailnet configuration,
 *  so it gets longer than a read — but still bounded, because a hung daemon must
 *  not hang a palette command. */
export const TAILSCALE_WRITE_TIMEOUT_MS = 15_000;

/**
 * Run one Tailscale command and return its stdout.
 *
 * `timeoutMs` is required rather than defaulted so no caller can accidentally
 * give a tailnet write the same 4 s a read gets; the caller's `signal` is passed
 * straight through, which is what cancels a command whose window closed, and a
 * deadline that fires is reported as that deadline rather than as a Tailscale
 * error. `locations` replaces the search list for the same reason `signal` is
 * there: production wants every known install, a test wants one it controls.
 */
export async function runTailscaleCli(
  args: string[],
  opts: {
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    /** Where to look for the CLI, in order. Defaults to this machine's known
     *  installs plus the `TAILSCALE_CLI` override. */
    locations?: readonly string[];
  },
): Promise<string> {
  for (const location of opts.locations ?? tailscaleCandidateLocations()) {
    try {
      const result = await execFileAsync(location, args, {
        timeout: opts.timeoutMs,
        signal: opts.signal,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      });
      // `String` rather than a cast: with `encoding: 'utf8'` Node hands back a
      // string, and a Node version that hands back a Buffer still reads the same
      // way, because a Buffer's own toString is the text.
      return String(result.stdout);
    } catch (error) {
      // Not installed here: try the next location. Anything else (a timeout, a
      // daemon that refuses, a killed child) is the answer, and retrying it at
      // the next location would only hide which one it was.
      if (errorCode(error) === 'ENOENT') continue;
      throw error;
    }
  }
  throw new Error(TAILSCALE_NOT_FOUND);
}
