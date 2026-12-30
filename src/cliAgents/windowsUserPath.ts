/** Refreshes Windows PATH from machine and user registry values for CLI lookup and spawn. */

import { execFile } from 'child_process';
import * as path from 'path';

const MACHINE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_KEY = 'HKCU\\Environment';

// reg.exe prints the value under the key header, four spaces deep:
//   HKEY_CURRENT_USER\Environment
//       Path    REG_EXPAND_SZ    C:\Users\me\AppData\Roaming\npm;…
// Both keys store `Path` as REG_EXPAND_SZ (its `%VAR%` tokens are what Windows
// expands at logon); REG_SZ appears when someone typed the value in by hand.
const REG_PATH_LINE = /^\s*Path\s+REG_(?:EXPAND_SZ|SZ)\s+(.*)$/im;

/** Which PATH a CLI child was given: the registry's current one, or the one VS Code started with. */
export type WindowsPathSource = 'fresh' | 'startup';

export interface WindowsPathRefresh {
  source: WindowsPathSource;
  /** The PATH a freshly opened terminal would carry. Present only when `source === 'fresh'`. */
  path?: string;
}

export interface WindowsUserPathDeps {
  /** Runs a program and returns its stdout exactly as the program printed it,
   *  or `undefined` when it could not answer. Defaults to the async `execFile`,
   *  so the two registry reads never block the extension host (about 90 ms
   *  measured with the synchronous form); injected so a unit test returns
   *  reg.exe's own output shape without ever touching the registry
   *  (CLAUDE.md: a fake returns what the real program returns). A fake may
   *  answer synchronously or with a promise; the reader awaits either. */
  execFile?: (
    file: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => string | undefined | Promise<string | undefined>;
}

/** Whether `env` names PATH under any casing. Windows matches environment names
 *  case-insensitively, but the object a program is handed keeps the caller's own
 *  spelling, so the answer has to come from every key. */
export function hasPathKey(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some((key) => key.toLowerCase() === 'path');
}

/** A copy of `env` with every PATH casing taken out, so the block a caller hands
 *  in can be the one key that reaches the child. The returned object is a copy;
 *  `env` is never mutated. */
export function withoutPathKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === 'path') delete result[key];
  }
  return result;
}

/** Puts `value` into `env` as the one PATH key that Windows, Node and `where`
 *  agree on. Windows matches environment names case-insensitively, but the
 *  programs read the object they are handed: `process.env` on Windows stores the
 *  name as `Path`, so `{ ...process.env, PATH: fresh }` carries both the stale
 *  `Path` and the fresh `PATH`, and which one wins is whichever sorts first.
 *  The returned object is a copy; `env` is never mutated. */
export function withWindowsPath(env: NodeJS.ProcessEnv, value: string): NodeJS.ProcessEnv {
  const result = withoutPathKeys(env);
  result.PATH = value;
  return result;
}

/** Reads the logon PATH without blocking the host thread; on failure the caller
 *  keeps the startup PATH and records that source in its spawn log. `execFile`
 *  is read at call time, not at import, so a module that only imports this file
 *  never touches `child_process` until a PATH refresh actually runs. */
function defaultExecFile(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        [...args],
        { encoding: 'utf8', env: { ...env }, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout) => resolve(error ? undefined : (stdout ?? undefined)),
      );
    } catch {
      // execFile throws synchronously for some inputs (a NUL byte in an env
      // value, for one). That is a failed read: the caller keeps the startup PATH.
      resolve(undefined);
    }
  });
}

/** Case-insensitive environment lookup: `process.env` on Windows matches names
 *  case-insensitively, while a plain object handed in by a test has exact keys. */
function lookupEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted) return env[key];
  }
  return undefined;
}

/** Expands `%VAR%` the way cmd.exe would, against the inherited environment —
 *  the same source `%SystemRoot%`, `%ProgramFiles%` and `%USERPROFILE%` come
 *  from at logon. Two passes so a machine value pointing at another variable
 *  resolves too; an unknown name is left as its literal text rather than
 *  guessed, and an entry that still contains `%` names a directory that does
 *  not exist, which `where` and `spawn` simply skip. */
function expandPercentTokens(value: string, env: NodeJS.ProcessEnv): string {
  let current = value;
  for (let pass = 0; pass < 2; pass++) {
    const next = current.replace(
      /%([^%]+)%/g,
      (whole, name: string) => lookupEnv(env, name) ?? whole,
    );
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Entries from one registry value, `%VAR%` expanded, blanks dropped. */
function registryEntries(value: string, env: NodeJS.ProcessEnv): string[] {
  return expandPercentTokens(value, env)
    .split(path.win32.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Entries VS Code already carried are already expanded by Windows, so they are
 *  taken as-is — rewriting them could change a folder that really does contain
 *  a `%` in its name. */
function inheritedEntries(env: NodeJS.ProcessEnv): string[] {
  return (lookupEnv(env, 'PATH') ?? '')
    .split(path.win32.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Windows paths are case-insensitive, and a trailing separator is the same
 *  directory: `…\nodejs` and `…\nodejs\` must not both survive. */
function dedupeKey(entry: string): string {
  return entry.replace(/[\\/]+$/u, '').toLowerCase();
}

/** Reads the machine then the user `Path`, merges them in the order Windows
 *  uses at logon, appends whatever VS Code already had (so its relative order
 *  survives), and dedupes case-insensitively keeping the first occurrence —
 *  which is the machine entry, the one Windows would have put first. */
export async function refreshWindowsPath(
  env: NodeJS.ProcessEnv = process.env,
  deps: WindowsUserPathDeps = {},
): Promise<WindowsPathRefresh> {
  const run = deps.execFile ?? defaultExecFile;
  const machine = await readPathValue(run, MACHINE_KEY, env);
  if (machine === undefined) return { source: 'startup' };
  const user = await readPathValue(run, USER_KEY, env);

  const seen = new Set<string>();
  const merged: string[] = [];
  const append = (entries: readonly string[]): void => {
    for (const entry of entries) {
      const key = dedupeKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  };
  append(registryEntries(machine, env));
  if (user !== undefined) append(registryEntries(user, env));
  append(inheritedEntries(env));

  if (merged.length === 0) return { source: 'startup' };
  return { source: 'fresh', path: merged.join(path.win32.delimiter) };
}

/** The environment block a child is spawned with: the PATH the registry holds
 *  right now in place of the one VS Code started with, so a CLI installed while
 *  the editor was open is found without a restart. Off Windows, and whenever the
 *  registry cannot be read, the block handed in comes back as it is — a machine
 *  that will not answer has only the startup PATH to give. */
export async function withFreshWindowsPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  deps: WindowsUserPathDeps = {},
): Promise<NodeJS.ProcessEnv> {
  if (platform !== 'win32') return env;
  const refresh = await refreshWindowsPath(env, deps);
  return refresh.path === undefined ? env : withWindowsPath(env, refresh.path);
}

/** The `Path` data reg.exe printed for `key`, or `undefined` when the key, the
 *  value, or reg.exe itself is absent — the one case that must not become a
 *  shorter PATH. */
async function readPathValue(
  execFile: NonNullable<WindowsUserPathDeps['execFile']>,
  key: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const output = await execFile('reg', ['query', key, '/v', 'Path'], env);
  const match = REG_PATH_LINE.exec(output ?? '');
  const value = match?.[1]?.trimEnd();
  return value ? value : undefined;
}
