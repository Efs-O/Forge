import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ForgeConfig } from '../config/types';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import {
  BackgroundExecutionManager,
  backgroundExecutionManager,
} from './BackgroundExecutionManager';
import { execCwdPreview, resolveExecCwd } from './execHelpers';
import {
  findGitBash,
  GIT_BASH_MISSING_MESSAGE,
  systemProbe,
  type RunnerProbe,
} from './execProgramResolver';
import { type ShellSecretCheck } from './shellPolicy';
import { classifyShellCall } from './shellToolCallGate';
import { applyCiWait } from './shellCiWait';
import { shellApproval, type ShellDeleteGateContext } from './shellToolApproval';
import type { ShellKind } from './shellCommandTokens';
import type { RegisteredTool } from './ToolRegistry';
import type { ToolHandlerContext, ToolHandlerResult } from './toolContract';
import { workFolderPathRefusal } from './workFolderWriteGuard';
import { shellToolAdvertisedDefinition, shellToolDefinition } from './shellToolSchema';
import {
  planShellCall,
  runShellInBackground,
  runShellForeground,
  shellEnvironment,
  shellRefusalMessage,
  shellWakePlan,
} from './shellToolRun';
/** `formatResult` now lives with the foreground runner that reads it; re-exported
 *  so the tests that name it keep one import path. */
export { formatResult } from './shellToolRun';

export { posixIdioms } from './commandHints';

export interface ShellToolOptions {
  exfilTaint?: import('./exfilTaint').ExfilTaintStore;
  getConfig?: () => ForgeConfig;
  manager?: BackgroundExecutionManager;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The home folder `~` and `$env:USERPROFILE` expand against, for the
   *  secret-path gate. Absent means `os.homedir()`; injectable so a test does
   *  not depend on who is logged in on this machine. */
  home?: string;
  /** Test seam; production resolves Git Bash by location. */
  bashPath?: string;
  /** Test seam for the Git Bash lookup; production probes with `where.exe`. */
  bashProbe?: RunnerProbe;
  /**
   * Folder appended to the child's PATH: `registerAllTools` passes VS Code's
   * bundled `rg`, since most machines have none on PATH.
   */
  ripgrepDir?: () => string | undefined;
  /** Live normalized roots that `ownerPaths.ts` forbids changing. */
  ownerOnly?: () => readonly string[];
  clankerMode?: (conversationId: string) => boolean;
}

/** The PATH helpers live in `shellPathEnv.ts`; re-exported so the tests that
 *  name them keep one import path. */
export { gitBashDir, withPathEntry } from './shellPathEnv';
import { gitBashDir } from './shellPathEnv';

/**
 * Unset `permissions.exec.shell` means bash everywhere Git Bash exists: local
 * models write bash, and on pwsh they lost rounds to `sort -rn` and unexpanded
 * globs. Windows without Git for Windows gets pwsh, and the tool's description
 * names whichever shell is active.
 */
function configuredShell(
  options: ShellToolOptions,
  requested: unknown,
  hasGitBash: () => boolean,
): ShellKind {
  if (requested === 'pwsh' || requested === 'bash') return requested;
  const configured = options.getConfig?.().permissions?.exec?.shell;
  if (configured) return configured === 'powershell' ? 'powershell' : configured;
  if ((options.platform ?? process.platform) !== 'win32') return 'bash';
  return hasGitBash() ? 'bash' : 'pwsh';
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const extensions =
    process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    if (!entry) continue;
    for (const extension of extensions) {
      const candidate = path.join(entry, name + (path.extname(name) ? '' : extension));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveShell(
  shell: ShellKind,
  options: ShellToolOptions,
  gitBashExe: () => string | undefined,
): { command: string; args: string[] } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (shell === 'pwsh' || shell === 'powershell') {
    if (shell === 'powershell' && platform !== 'win32') {
      throw new Error(
        'powershell: Windows PowerShell is only available on Windows; choose pwsh or bash.',
      );
    }
    const executable =
      shell === 'pwsh' ? (platform === 'win32' ? 'pwsh.exe' : 'pwsh') : 'powershell.exe';
    const found =
      findOnPath(executable, env) ??
      (shell === 'pwsh' && env.ProgramFiles
        ? path.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')
        : undefined);
    const prefix = '[Console]::OutputEncoding=[Text.Encoding]::UTF8;';
    return {
      command: found ?? executable,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', prefix],
    };
  }
  if (options.bashPath && platform !== 'win32') {
    return { command: options.bashPath, args: ['-c'] };
  }
  if (platform === 'win32') {
    const bash = gitBashExe();
    if (!bash) throw new Error(GIT_BASH_MISSING_MESSAGE);
    return { command: bash, args: ['--noprofile', '--norc', '-c'] };
  }
  return { command: fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash', args: ['-c'] };
}

function invocation(
  shell: ShellKind,
  command: string,
  options: ShellToolOptions,
  gitBashExe: () => string | undefined,
): { command: string; args: string[] } {
  const resolved = resolveShell(shell, options, gitBashExe);
  if (shell === 'pwsh' || shell === 'powershell') {
    resolved.args[resolved.args.length - 1] =
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8;${command}`;
  } else resolved.args.push(command);
  return resolved;
}

/**
 * The folders a redirected recursive delete would be accepted inside, plus the
 * command's own execution folder: what `shellToolApproval.ts` needs to decide
 * whether `delete_file` could actually do this delete. `extra_file_roots` is
 * read live, so a config reload widens the answer without re-registering the
 * tool — the same reason `checkFor` reads config live.
 */
function deleteGateFor(
  options: ShellToolOptions,
  args: Record<string, unknown>,
): ShellDeleteGateContext {
  const base = execCwdPreview(typeof args['cwd'] === 'string' ? args['cwd'] : undefined);
  return {
    workspaceRoot: defaultWorkspaceRoot(),
    extraFileRoots: options.getConfig?.().extra_file_roots ?? [],
    platform: options.platform ?? process.platform,
    home: options.home ?? os.homedir(),
    ...(base ? { cwd: base } : {}),
  };
}

/** One shell call, split out of the tool factory so the factory stays small.
 *  Everything the handler needs from its closure travels through `params`. */
interface ShellCallParams {
  args: Record<string, unknown>;
  context?: ToolHandlerContext | undefined;
  options: ShellToolOptions;
  platform: NodeJS.Platform;
  shellFor: (requested: unknown) => ShellKind;
  checkFor: (args: Record<string, unknown>) => ShellSecretCheck;
  gitBash: () => string | undefined;
  gitBashExe: () => string | undefined;
  manager: BackgroundExecutionManager;
}

async function runShellCall(params: ShellCallParams): Promise<ToolHandlerResult> {
  const { args, context, options, platform, shellFor, checkFor, gitBash, gitBashExe, manager } =
    params;
  const plan = planShellCall(args, platform, shellFor);
  const classified = classifyShellCall(args, plan.shell, checkFor(args));
  const refusal = shellRefusalMessage(classified, context);
  if (refusal) throw new Error(refusal);
  const wakeOnExit = shellWakePlan(args, plan.background, context?.conversationId);
  const resolvedCwd = resolveExecCwd(plan.suppliedCwd);
  const workFolderRefusal = plan.suppliedCwd
    ? workFolderPathRefusal(plan.suppliedCwd, resolvedCwd.cwd)
    : undefined;
  if (workFolderRefusal) throw new Error(workFolderRefusal);
  const resolved = invocation(plan.shell, plan.command, options, gitBashExe);
  // The mechanical CI-lock wait (plan Part 2): a heavy command waits for a
  // live holder before it runs — the foreground waits here, and a background
  // call gets a wrapper that owns the wait.
  const ciWait = await applyCiWait({
    command: plan.command,
    background: plan.background,
    resolved,
    timeoutNamed: typeof args['timeout'] === 'number',
    timeoutMs: plan.timeout,
    ciEnv: options.env ?? process.env,
    signal: context?.abortSignal,
  });
  const environment = await shellEnvironment({
    env: options.env,
    ripgrepDir: options.ripgrepDir,
    platform,
    gitBash,
    conversationId: context?.conversationId,
    background: plan.background,
    // Same rule as the kill timer below: a background call without a named
    // timeout tells its child nothing, and the wait then uses its own limit.
    timeoutMs: plan.background && typeof args['timeout'] !== 'number' ? undefined : plan.timeout,
  });
  if (plan.background) {
    // The stop checks' evidence for a background run: recorded now with a
    // null exit code, the run finishing later is not tracked.
    context?.turnEvidence?.recordCommand(plan.command, null);
    return runShellInBackground({
      manager,
      resolved: ciWait.backgroundResolved,
      cwd: resolvedCwd.cwd,
      cwdNote: resolvedCwd.note,
      // The kill timer only travels when the caller named one: an omitted
      // `timeout` leaves the job without a timer, and completion keys on the
      // shell's exit plus the drain grace (BL-111) instead. A CI-wait wrapper
      // job carries NO manager timer — the wrapper enforces the timeout after
      // its wait, so the wait never eats into it (plan Part 2).
      timeoutMs:
        ciWait.needsCiWait || typeof args['timeout'] !== 'number' ? undefined : plan.timeout,
      timeoutNote: plan.timeoutPlan.note,
      env: ciWait.ciWaitEnv ? { ...environment, ...ciWait.ciWaitEnv } : environment,
      wakeOnExit,
      conversationId: context?.conversationId,
      elevatedProcess: classified.elevatedProcess,
    });
  }
  return runShellForeground({
    resolved,
    cwd: resolvedCwd.cwd,
    cwdNote: resolvedCwd.note,
    timeout: plan.timeout,
    env: environment,
    context,
    classified,
    shell: plan.shell,
    command: plan.command,
    exfilTaint: options.exfilTaint,
    waitNote: ciWait.waitNote,
  });
}

export function makeShellTool(options: ShellToolOptions = {}): RegisteredTool {
  const platform = options.platform ?? process.platform;
  const manager = options.manager ?? backgroundExecutionManager;
  const bashProbe = options.bashProbe ?? systemProbe();
  // Git Bash is looked up once per tool instance, not on every bash call: each
  // lookup is a synchronous `where.exe` spawn. Only a found bash.exe is cached; it
  // is checked again on each call and looked up again once that file is gone. Git
  // in a standard install folder is found on the next call after it appears (a
  // plain existence check). Git that is only on PATH is searched by `where.exe`,
  // whose miss is trusted for PROGRAM_MISS_TTL_MS (30 s), so it shows up within
  // that window, not necessarily on the next call.
  let bashExe: string | undefined;
  const gitBashExe = (): string | undefined => {
    if (options.bashPath) return options.bashPath;
    if (bashExe === undefined || !bashProbe.exists(bashExe)) {
      bashExe = findGitBash(bashProbe, options.env ?? process.env);
    }
    return bashExe;
  };
  const gitBash = (): string | undefined => {
    const exe = gitBashExe();
    return exe === undefined ? undefined : gitBashDir({ bashPath: exe });
  };
  const shellFor = (requested: unknown): ShellKind =>
    configuredShell(options, requested, () => gitBash() !== undefined);
  /**
   * The gates' view of one call: the tool's config, home and platform, plus the
   * two things only this call knows — the folder its relative paths resolve
   * against, and the owner-only roots. Both are read here rather than in
   * `classifyShellCommand` because `approval`, `autoApproveIf` and the handler
   * are three calls of the same classifier and must give the same answer for the
   * same `args`: a refusal the handler alone saw would be a card first.
   */
  const checkFor = (args: Record<string, unknown>): ShellSecretCheck => {
    const roots = options.ownerOnly?.();
    const base = execCwdPreview(typeof args['cwd'] === 'string' ? args['cwd'] : undefined);
    return {
      ...(options.getConfig ? { getConfig: options.getConfig } : {}),
      ...(options.home ? { home: options.home } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(roots && roots.length > 0 ? { ownerOnly: roots } : {}),
      ...(base ? { cwd: base } : {}),
    };
  };
  const tool: RegisteredTool = {
    definition: shellToolDefinition,
    describe: () => shellToolAdvertisedDefinition(platform === 'win32', shellFor(undefined)),
    permission: 'headless',
    refuseBeforeApproval: (args) => {
      const supplied = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
      const preview = execCwdPreview(supplied);
      const refusal = supplied && preview ? workFolderPathRefusal(supplied, preview) : undefined;
      return refusal ? `Error: ${refusal}` : undefined;
    },
    approval: async (args, approvalContext) => {
      const shell = shellFor(args['shell']);
      return shellApproval({
        args,
        approvalContext,
        shell,
        classified: classifyShellCall(args, shell, checkFor(args)),
        clankerModeFor: options.clankerMode,
        deleteGate: deleteGateFor(options, args),
      });
    },
    autoApproveIf: (args) =>
      ['read_only', 'refused'].includes(
        classifyShellCall(args, shellFor(args['shell']), checkFor(args)).classification,
      ),
    handler: (args, context) =>
      runShellCall({
        args,
        context,
        options,
        platform,
        shellFor,
        checkFor,
        gitBash,
        gitBashExe,
        manager,
      }),
  };
  return tool;
}
