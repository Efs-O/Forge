/** Pure argv and environment builders for CLI agent spawns. No `vscode` and no
 *  logger import, so the uninstall bundle (`src/uninstall.ts`) can use them. */
import * as path from 'path';
import {
  refreshWindowsPath,
  withWindowsPath,
  type WindowsPathRefresh,
  type WindowsPathSource,
  type WindowsUserPathDeps,
} from './windowsUserPath';
import {
  buildWindowsCmdShellInvocation,
  needsWindowsCmdShellWrap,
  unwrapNpmCmdShim,
} from './windowsCmdShim';

export interface SpawnCliProcessOptions {
  executable: string;
  args: readonly string[];
  cwd: string;
  stdin?: 'ignore' | 'pipe';
  /** Variables layered over the inherited environment. */
  env?: Readonly<Record<string, string>>;
  /** Names the CLI in the one-line start log. Defaults to the executable's
   *  basename without its extension — derived from the path, not guessed. */
  cliName?: string;
}

export interface CliProcessInvocation {
  file: string;
  args: string[];
  windowsCmdWrapped: boolean;
  /** Which PATH the child resolves names against: `fresh` is the machine+user
   *  PATH the registry holds right now (what a newly opened terminal gets),
   *  `startup` is the snapshot VS Code started with. Travels with the
   *  invocation so the node lookup, the child environment and the start log
   *  line can never describe three different PATHs. */
  pathSource: WindowsPathSource;
  /** The refreshed PATH, present only when `pathSource === 'fresh'`.
   *  Never logged: environment values are where the user's tokens sit. */
  refreshedPath?: string;
}

/** Seams for {@link buildCliProcessInvocation}, so a unit test never reads the
 *  registry, spawns `where.exe` or depends on the machine's real PATH. */
export interface CliInvocationDeps {
  /** `reg` reader for the Windows PATH refresh. */
  execFile?: WindowsUserPathDeps['execFile'];
  /** Filesystem probe for the shim's target and the `node.exe` beside it. */
  exists?: (candidate: string) => boolean;
  /** PATH search for `node.exe`. */
  which?: (program: string, pathValue: string) => string | undefined;
  /** Environment the refreshed PATH is merged against and the child is spawned
   *  from. Defaults to `process.env`; a test that sets it must pass the same
   *  value to {@link buildCliSpawnEnvironment}, or the two disagree.
   *  Production callers never set it. */
  env?: NodeJS.ProcessEnv;
}

/** The name to put in a message about this executable: the caller's `cliName`
 *  when it has one, otherwise the basename without the extension the user typed
 *  and will install. `path.win32.basename` so a `C:\…` path still splits on
 *  Linux and macOS (CLAUDE.md's `path.basename` trap). */
export function cliLabelFromExecutable(executable: string, cliName?: string): string {
  return cliName ?? path.win32.basename(executable).replace(/\.(cmd|bat|exe|ps1|js)$/i, '');
}

const inheritedSessionVariables = [
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'COPILOT_AGENT_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
] as const;

/** The one child environment builder; agent identity never crosses Forge's boundary.
 *
 *  `refreshedWindowsPath` is what `windowsUserPath.ts` read from the registry at
 *  this spawn. An override that names PATH itself keeps its value — an explicit
 *  setting beats a refreshed one — otherwise the child, and every subprocess the
 *  CLI starts, resolves names the way a freshly opened terminal would instead of
 *  the way VS Code did when it started. */
export function buildCliSpawnEnvironment(
  inherited: NodeJS.ProcessEnv = process.env,
  overrides: Readonly<Record<string, string>> = {},
  refreshedWindowsPath?: string,
): NodeJS.ProcessEnv {
  const environment = { ...inherited, ...overrides };
  for (const name of inheritedSessionVariables) delete environment[name];
  const overrideNamesPath = Object.keys(overrides).some((key) => key.toLowerCase() === 'path');
  // `withWindowsPath` drops whatever casing the inherited block happened to use,
  // so the child gets one PATH, not two that Windows would have to choose
  // between — the same rule `where`'s environment block and the probe's own
  // block follow, so the three can never disagree.
  if (refreshedWindowsPath && !overrideNamesPath) {
    return withWindowsPath(environment, refreshedWindowsPath);
  }
  return environment;
}

/** Builds the exact argv used by {@link spawnCliProcess}: an npm `.cmd` shim's
 *  target directly when it can be read, otherwise an escaped cmd.exe line.
 *  On Windows it also resolves the PATH the child will be given, because an npm
 *  node-script shim needs an absolute `node.exe` rather than a name to be
 *  resolved later (`resolveShimNodeExecutable` in `windowsCmdShim.ts`). */
export function buildCliProcessInvocation(
  options: SpawnCliProcessOptions,
  platform: NodeJS.Platform = process.platform,
  deps: CliInvocationDeps = {},
): CliProcessInvocation {
  const baseEnv = deps.env ?? process.env;
  // Explicit win32 gate, as in the argv branch below: nothing on POSIX pays for
  // a registry read, and nothing on POSIX needs one.
  const refresh: WindowsPathRefresh =
    platform === 'win32'
      ? refreshWindowsPath(baseEnv, deps.execFile ? { execFile: deps.execFile } : {})
      : { source: 'startup' };
  const pathFields: Pick<CliProcessInvocation, 'pathSource' | 'refreshedPath'> =
    refresh.path !== undefined
      ? { pathSource: 'fresh', refreshedPath: refresh.path }
      : { pathSource: 'startup' };
  if (platform !== 'win32' || !needsWindowsCmdShellWrap(options.executable)) {
    return {
      file: options.executable,
      args: [...options.args],
      windowsCmdWrapped: false,
      ...pathFields,
    };
  }
  const direct = unwrapNpmCmdShim(options.executable, {
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.which ? { which: deps.which } : {}),
    // Search the PATH the child is actually about to get: the refreshed one when
    // the registry answered, otherwise the inherited one, which is what
    // buildCliSpawnEnvironment keeps.
    nodePath: refresh.path ?? baseEnv['PATH'] ?? baseEnv['Path'] ?? '',
    cliLabel: cliLabelFromExecutable(options.executable, options.cliName),
  });
  if (direct) {
    return {
      file: direct.file,
      args: [...direct.args, ...options.args],
      windowsCmdWrapped: false,
      ...pathFields,
    };
  }
  return {
    ...buildWindowsCmdShellInvocation(options.executable, [...options.args]),
    windowsCmdWrapped: true,
    ...pathFields,
  };
}
