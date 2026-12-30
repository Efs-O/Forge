/**
 * Item 4 of the 2026-12-30 security audit: commands that delete or persist outside
 * the command itself and ran with no card. Each rule is a `dangerous` stop (a card),
 * built the way the deny list builds its other stops, and each matches whole tokens.
 *
 * Two families. The destructive one is a delete that a find, a disk tool or the .NET
 * file API makes. The persistent one is a write that outlives the command: a shell
 * startup file, a git hook, a git config key that runs code, a crontab, a scheduled
 * task. A read of any of those paths stays free; only the write asks.
 *
 * A redirect (`echo x >> ~/.bashrc`) is not a statement token, so the classifier reads
 * it through `persistenceRedirectRule` rather than through a match function.
 */
import type { ShellTokenRule } from './DenyList';
import {
  baseProgram,
  colonBoundValue,
  commandIndexes,
  gitCommandTokens,
  lower,
  skipCommandWrappers,
  splitGitGlobals,
} from './shellCommandTokens';

/** A stop the card shows: `dangerous`, answered by the owner, refused unattended. */
const stop = (
  description: string,
  alternative: string,
  match: ShellTokenRule['match'],
): ShellTokenRule => ({
  class: 'dangerous',
  description,
  alternative,
  gateKind: 'denyList',
  match,
});

/** The shell startup files, git's and ssh's files that run or grant access later. Each
 *  is matched as a whole path: the file itself, or a path ending in `/<name>`. */
const PERSISTENT_FILE_NAMES = [
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.bash_login',
  '.zlogin',
  '.zshenv',
  '.config/fish/config.fish',
  '.gitconfig',
  '.ssh/authorized_keys',
];

/** Directories whose every file runs later: git's hooks and fish's conf.d. */
const PERSISTENT_DIRECTORIES = ['.git/hooks/', '.config/fish/conf.d/'];
/** A PowerShell profile script under either PowerShell folder (lower case, slashes folded). */
const POWERSHELL_PROFILE_SCRIPT =
  /(?:^|\/)(?:windows)?powershell\/(?:microsoft\.powershell_profile|profile)\.ps1$/u;
/** The Windows Startup folder: every program in it runs at sign-in. */
const STARTUP_FOLDER = /(?:^|\/)start menu\/programs\/startup(?:\/|$)/u;

/** Whether a write to `raw` outlives the command. Quotes are stripped and backslashes
 *  folded, so a Windows path and a quoted one judge alike. `$PROFILE` is the
 *  PowerShell profile and is a variable, not a path, so it matches by its name. */
function isPersistenceTarget(raw: string): boolean {
  const path = raw
    .replace(/^["']|["']$/gu, '')
    .replace(/\\/gu, '/')
    .toLowerCase();
  if (path.startsWith('$profile')) return true;
  if (PERSISTENT_DIRECTORIES.some((dir) => path.startsWith(dir) || path.includes(`/${dir}`)))
    return true;
  if (POWERSHELL_PROFILE_SCRIPT.test(path) || STARTUP_FOLDER.test(path)) return true;
  return PERSISTENT_FILE_NAMES.some((name) => path === name || path.endsWith(`/${name}`));
}

/** Commands whose every non-flag argument is a file they write. */
const WRITES_EVERY_ARGUMENT = new Set(['tee', 'set-content', 'add-content', 'out-file']);
/** Commands whose last non-flag argument is the destination they write. */
const WRITES_LAST_ARGUMENT = new Set(['cp', 'mv', 'copy', 'move', 'copy-item', 'move-item']);

/** A statement that writes a persistent file by name: `tee -a ~/.bashrc`,
 *  `Add-Content $PROFILE "x"`, `cp x .git/hooks/post-checkout`. A copy's source is a
 *  read, so only its destination is judged. */
function isPersistentWriteStatement(tokens: readonly string[]): boolean {
  const start = skipCommandWrappers(tokens);
  const head = baseProgram(tokens[start] ?? '');
  // A colon-bound parameter (`-Path:$PROFILE`) carries its value after the colon.
  const args = tokens.slice(start + 1).flatMap((token) => {
    const bound = colonBoundValue(token);
    if (bound !== undefined) return [bound];
    return token.startsWith('-') ? [] : [token];
  });
  if (WRITES_EVERY_ARGUMENT.has(head)) return args.some(isPersistenceTarget);
  if (WRITES_LAST_ARGUMENT.has(head)) {
    const destination = args[args.length - 1];
    return destination !== undefined && isPersistenceTarget(destination);
  }
  return false;
}

/** The `git config` keys that name a program git runs later: a hook directory, a file
 *  monitor, the ssh command. Keys are case-insensitive in git, so they are folded. */
const CODE_RUNNING_GIT_KEYS = new Set(['core.hookspath', 'core.fsmonitor', 'core.sshcommand']);
/** `git config` forms that only read: they print or get a value, and write nothing. */
const GIT_CONFIG_READ_FLAGS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--list',
  '-l',
]);

/** `git config [--global|--local|…] core.hooksPath <value>`: a key that runs code, with
 *  a value to set. The read forms (`--get`, `--list`) and a bare key with no value are
 *  free. Scope flags and a `--file` value sit before the key, so the key is found
 *  wherever it stands in the arguments. */
function isCodeRunningGitConfigWrite(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['git']).some((index) => {
    const rest = lower(tokens.slice(index + 1));
    if (rest[0] !== 'config') return false;
    const args = rest.slice(1);
    if (args.some((token) => GIT_CONFIG_READ_FLAGS.has(token))) return false;
    return args.some(
      (token, position) =>
        CODE_RUNNING_GIT_KEYS.has(token) &&
        position + 1 < args.length &&
        !(args[position + 1] ?? '').startsWith('-'),
    );
  });
}

/** `git -c core.hooksPath=…` (and the other code-running keys) sets the key for one
 *  command, which is the same run-later code as `git config`. The key is the whole token
 *  before its `=`, case-insensitive. */
function isCodeRunningGitOverride(tokens: readonly string[]): boolean {
  const globals = splitGitGlobals(tokens).globals;
  return globals.some((token, position) => {
    if (token === '-c' || token === '--config-env')
      return isCodeRunningKeyValue(globals[position + 1]);
    if (token.startsWith('--config-env=')) return isCodeRunningKeyValue(token.slice(13));
    if (token.startsWith('-c')) return isCodeRunningKeyValue(token.slice(2));
    return false;
  });
}
function isCodeRunningKeyValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const equals = value.indexOf('=');
  return equals > 0 && CODE_RUNNING_GIT_KEYS.has(value.slice(0, equals).toLowerCase());
}
/** Either form of a git setting that runs code: `git config` or `git -c`. */
function isCodeRunningGit(tokens: readonly string[]): boolean {
  return isCodeRunningGitConfigWrite(gitCommandTokens(tokens)) || isCodeRunningGitOverride(tokens);
}

/** `crontab -e`, `-r`, `<file>`, or no argument (which reads the table from stdin).
 *  `crontab -l` prints and is free, whatever other flags sit beside it. */
function isCrontabWrite(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['crontab']).some((index) => {
    const args = lower(tokens.slice(index + 1));
    if (args.includes('-l')) return false;
    if (args.length === 0) return true;
    return args.some((token) => token === '-e' || token === '-r' || !token.startsWith('-'));
  });
}

/** `schtasks /create …` and `Register-ScheduledTask`: a task that runs later. The
 *  `/query` form is a read and stays free. */
function isScheduledTaskCreate(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['schtasks', 'register-scheduledtask']).some((index) => {
    if (baseProgram(tokens[index] ?? '') === 'register-scheduledtask') return true;
    return lower(tokens.slice(index + 1)).includes('/create');
  });
}

/** `find … -delete`, or `find … -exec|-execdir|-ok|-okdir rm …`: find deletes what it
 *  matched. A `-name` or `-print` without either is a read and stays free. */
const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
/** Programs that delete what they are given. `remove-item` is PowerShell's rm. */
const DELETE_PROGRAMS = new Set(['rm', 'unlink', 'shred', 'remove-item']);
/** Shells that take a command string after `-c`: find can hand them a delete. */
const SHELLS_WITH_C = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell']);
function isFindDeleteOrExecRm(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['find']).some((index) => {
    const args = lower(tokens.slice(index + 1));
    return args.some(
      (token, position) =>
        token === '-delete' ||
        (FIND_EXEC_FLAGS.has(token) && execRunsDelete(execArgv(args, position))),
    );
  });
}
/** The command find runs for one -exec: its words up to the `;` or `+` that ends it. */
function execArgv(args: readonly string[], flagAt: number): string[] {
  const argv: string[] = [];
  for (const token of args.slice(flagAt + 1)) {
    if (token === ';' || token === '\\;' || token === '+') break;
    argv.push(token);
  }
  return argv;
}
/** Whether an -exec command deletes: a delete program itself, or a shell whose `-c`
 *  string has a statement that starts with one. Statements are split on `;`, `|`, `&`. */
function execRunsDelete(argv: readonly string[]): boolean {
  const program = baseProgram(argv[0] ?? '');
  if (DELETE_PROGRAMS.has(program)) return true;
  if (!SHELLS_WITH_C.has(program)) return false;
  const at = argv.indexOf('-c');
  const script = at < 0 ? undefined : argv[at + 1];
  if (script === undefined) return false;
  return script
    .split(/[;|&]+/u)
    .some((statement) => DELETE_PROGRAMS.has(baseProgram(statement.trim().split(/\s+/u)[0] ?? '')));
}

/** Disk and partition tools, `mkfs` (and `mkfs.<fs>`), and `dd` writing to a device. */
const DISK_TOOLS = new Set(['format-volume', 'clear-disk', 'initialize-disk', 'remove-partition']);
/** A disk, partition or volume that `dd of=` would overwrite. The null, zero and stdio
 *  nodes are ordinary output, so they are not listed. Backslashes are folded so
 *  `\\.\PhysicalDrive1` judges like its slash form. */
const REAL_DEVICE = /^(?:\/dev\/(?:sd|hd|xvd|vd|nvme|disk|mmcblk)|\/\/\.\/physicaldrive)/u;
function isRealDeviceOperand(token: string): boolean {
  const path = token.toLowerCase().replace(/\\/gu, '/');
  return path.startsWith('of=') && REAL_DEVICE.test(path.slice(3));
}
function isDiskOrFilesystemWipe(tokens: readonly string[]): boolean {
  const head = baseProgram(tokens[skipCommandWrappers(tokens)] ?? '');
  if (DISK_TOOLS.has(head) || head === 'mkfs' || head.startsWith('mkfs.')) return true;
  return head === 'dd' && tokens.some(isRealDeviceOperand);
}

/** `[IO.Directory]::Delete(…)`, `[System.IO.File]::Delete(…)` and the other static
 *  delete calls of the .NET file API, written as the one PowerShell token that opens
 *  them. */
const DOTNET_DELETE = /^\[(?:system\.)?io\.(?:directory|file)\]::delete(?:\(|$)/iu;
function isDotNetFileDelete(tokens: readonly string[]): boolean {
  return tokens.some((token) => DOTNET_DELETE.test(token));
}

/**
 * The redirect form of the persistent write: `echo x >> ~/.bashrc`, `echo x >
 * .git/hooks/pre-commit`. The classifier calls this with the parsed redirects, because
 * a redirect target is not one of a statement's tokens.
 */
export function persistenceRedirectRule(
  redirects: readonly { target: string }[],
): ShellTokenRule | undefined {
  if (!redirects.some((redirect) => isPersistenceTarget(redirect.target))) return undefined;
  return persistentWriteStop;
}

const PERSISTENT_WRITE_ALTERNATIVE =
  'An agent does not write shell startup files, git hooks, git config keys that run code, ' +
  'crontab or scheduled tasks. Ask the owner to make this change by hand.';

const persistentWriteStop = stop(
  'writes a file or setting that runs later (a shell startup file, a PowerShell profile, the Windows Startup folder, a git hook, a git config key that runs code)',
  PERSISTENT_WRITE_ALTERNATIVE,
  isPersistentWriteStatement,
);

/**
 * The item-4 stops as deny-list rules. Appended after the existing families so a
 * command the older rules already answer keeps its answer.
 */
export function dangerousStopRules(): ShellTokenRule[] {
  return [
    persistentWriteStop,
    {
      ...stop(
        'sets a git config key that runs code (core.hooksPath, core.fsmonitor, core.sshCommand), by git config or by git -c',
        PERSISTENT_WRITE_ALTERNATIVE,
        isCodeRunningGit,
      ),
      keepGitGlobals: true,
    },
    stop('edits the crontab', PERSISTENT_WRITE_ALTERNATIVE, isCrontabWrite),
    stop('creates a scheduled task', PERSISTENT_WRITE_ALTERNATIVE, isScheduledTaskCreate),
    stop(
      'find deletes what it matches, or runs a delete (rm, unlink, shred, Remove-Item) on each match, also through a shell -c',
      'Use delete_file on named files, or list the matches with find ... -print and delete them by name.',
      isFindDeleteOrExecRm,
    ),
    stop(
      'wipes a disk, partition or filesystem',
      'An agent does not format or wipe a device. Ask the owner to do it by hand.',
      isDiskOrFilesystemWipe,
    ),
    stop(
      'deletes a file or folder through the .NET file API',
      'Use delete_file on a named path, so the delete is checked and undoable.',
      isDotNetFileDelete,
    ),
  ];
}
