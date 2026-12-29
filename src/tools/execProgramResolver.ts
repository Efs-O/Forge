import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { withWindowsPath } from '../cliAgents/windowsUserPath';

/** Injectable PATH probe for locating Git Bash without ever resolving System32\bash.exe. */
export interface RunnerProbe {
  /** Every full path the lookup reports for `program`. `pathValue` searches that
   *  PATH instead of the inherited one — `where` follows the environment block it
   *  is given — so a refreshed PATH can be searched without mutating
   *  `process.env`, which would change the whole extension host. Optional, so
   *  existing probes and callers that take one argument are unchanged. */
  which(program: string, pathValue?: string): string[];
  exists(candidate: string): boolean;
}

/** How long a lookup that found nothing is trusted. A tool installed mid-session
 *  is found once this lapses; a hit is never expired, because its key already
 *  changes whenever PATH does. */
export const PROGRAM_MISS_TTL_MS = 30_000;

interface CachedProgramLookup {
  found: string[];
  at: number;
}
/** Keyed by program and the PATH it was searched on, so a refreshed PATH misses. */
const programLookups = new Map<string, CachedProgramLookup>();

function runWhere(program: string, pathValue: string | undefined): string[] {
  const lookup = childProcess.spawnSync('where.exe', [program], {
    encoding: 'utf8',
    ...(pathValue === undefined ? {} : { env: withWindowsPath(process.env, pathValue) }),
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return (lookup.stdout ?? '')
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/^INFO:/iu.test(entry));
}

/** `where.exe` for `program`, answered from memory while the same PATH is searched.
 *  Each miss is a synchronous spawn, so a per-call lookup stalled the extension host.
 *  A hit keeps only the paths that still exist (a stat, not a spawn); when none do,
 *  the program was moved or removed, so the lookup runs again. */
export function whereProgram(program: string, pathValue?: string): string[] {
  const key = `${program}\0${pathValue ?? process.env.PATH ?? ''}`;
  const now = Date.now();
  const hit = programLookups.get(key);
  if (hit) {
    const live = hit.found.filter((found) => fs.existsSync(found));
    if (live.length > 0) return live;
    if (hit.found.length === 0 && now - hit.at < PROGRAM_MISS_TTL_MS) return hit.found;
  }
  const found = runWhere(program, pathValue);
  programLookups.set(key, { found, at: now });
  return found;
}

/** Forget every cached program lookup; tests use it, production never needs it. */
export function clearProgramLookups(): void {
  programLookups.clear();
}

/** Shared synchronous `where.exe` probe; filters its stdout `INFO:` diagnostics so they are not mistaken for executable paths. */
export function systemProbe(): RunnerProbe {
  return {
    which: (program, pathValue) => whereProgram(program, pathValue),
    exists: fs.existsSync,
  };
}

/** The refusal when no Git for Windows is installed; one text for every caller. */
export const GIT_BASH_MISSING_MESSAGE =
  'bash: Git Bash was not found. A bare bash here would launch WSL. Install Git for Windows to use shell: bash.';

/** The `bin\bash.exe` of the first Git for Windows the probe finds, or undefined. */
export function findGitBash(
  probe: RunnerProbe = systemProbe(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const roots = [env.ProgramW6432, env.ProgramFiles]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => path.win32.join(dir, 'Git'));
  if (env.LOCALAPPDATA) roots.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git'));
  const bashIn = (gitRoots: string[]): string | undefined =>
    gitRoots.map((root) => path.win32.join(root, 'bin', 'bash.exe')).find(probe.exists);
  // The standard folders first: a PATH search (a `where.exe` spawn) only when they
  // miss. The first existing candidate is the same one the single list gave.
  const standard = bashIn(roots);
  if (standard) return standard;
  return bashIn(probe.which('git.exe').map((git) => path.win32.dirname(path.win32.dirname(git))));
}

export function resolveGitBash(
  probe: RunnerProbe = systemProbe(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const bash = findGitBash(probe, env);
  if (bash) return bash;
  throw new Error(GIT_BASH_MISSING_MESSAGE);
}
