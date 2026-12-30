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
import { baseProgram, commandIndexes, lower, skipCommandWrappers } from './shellCommandTokens';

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
  '.config/fish/config.fish',
  '.gitconfig',
  '.ssh/authorized_keys',
];

/** Whether a write to `raw` outlives the command. Quotes are stripped and backslashes
 *  folded, so a Windows path and a quoted one judge alike. `$PROFILE` is the
 *  PowerShell profile and is a variable, not a path, so it matches by its name. */
function isPersistenceTarget(raw: string): boolean {
  const path = raw
    .replace(/^["']|["']$/gu, '')
    .replace(/\\/gu, '/')
    .toLowerCase();
  if (path.startsWith('$profile')) return true;
  if (path.startsWith('.git/hooks/') || path.includes('/.git/hooks/')) return true;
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
  const args = tokens.slice(start + 1).filter((token) => !token.startsWith('-'));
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
function isFindDeleteOrExecRm(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['find']).some((index) => {
    const args = lower(tokens.slice(index + 1));
    return args.some(
      (token, position) =>
        token === '-delete' ||
        (FIND_EXEC_FLAGS.has(token) && baseProgram(args[position + 1] ?? '') === 'rm'),
    );
  });
}

/** Disk and partition tools, `mkfs` (and `mkfs.<fs>`), and `dd` writing to a device. */
const DISK_TOOLS = new Set(['format-volume', 'clear-disk', 'initialize-disk', 'remove-partition']);
function isDiskOrFilesystemWipe(tokens: readonly string[]): boolean {
  const head = baseProgram(tokens[skipCommandWrappers(tokens)] ?? '');
  if (DISK_TOOLS.has(head) || head === 'mkfs' || head.startsWith('mkfs.')) return true;
  return head === 'dd' && tokens.some((token) => token.toLowerCase().startsWith('of=/dev/'));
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
  'writes a file or setting that runs later (a shell startup file, a git hook, a git config key that runs code)',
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
    stop(
      'changes a git config key that runs code (core.hooksPath, core.fsmonitor, core.sshCommand)',
      PERSISTENT_WRITE_ALTERNATIVE,
      isCodeRunningGitConfigWrite,
    ),
    stop('edits the crontab', PERSISTENT_WRITE_ALTERNATIVE, isCrontabWrite),
    stop('creates a scheduled task', PERSISTENT_WRITE_ALTERNATIVE, isScheduledTaskCreate),
    stop(
      'find deletes what it matches, or runs rm on each match',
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
