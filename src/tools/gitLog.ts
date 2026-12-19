/** Builds `git log`/`git show` arguments and frames records for direct CLI output. */

const MAX_ENTRIES_LIMIT = 500;

/** Uses newline-separated fixed fields and NUL-separated commits; NUL cannot appear in a commit object, so message text cannot confuse record boundaries. */
const FORMAT = '--format=%H%n%an%n%aI%n%B';

interface GitLogEntry {
  hash: string;
  authorName: string;
  /** Author date, ISO-8601, exactly as git printed it. */
  authorDate: string;
  /** Full commit body, unnormalised. */
  message: string;
}

export function gitLogArgs(maxEntries: number, ref?: string, relativePath?: string): string[] {
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES_LIMIT) {
    throw new Error(
      `git_read operation "log": max_entries must be an integer between 1 and ${MAX_ENTRIES_LIMIT} (got ${String(maxEntries)})`,
    );
  }
  const args = ['log', `--max-count=${maxEntries}`, FORMAT, '-z'];
  if (ref !== undefined) {
    if (ref.startsWith('-')) {
      throw new Error(
        `git_read operation "log": branch "${ref}" is not a valid ref (it looks like an option)`,
      );
    }
    if (ref === '' || /[\0\n\r]/.test(ref)) {
      throw new Error(
        'git_read operation "log": branch must be a non-empty ref without control characters',
      );
    }
    args.push(ref);
  }
  // Everything before `--` is a revision. Without it, a ref that is also a
  // filename would be read as a pathspec and silently log the wrong thing.
  args.push('--');
  if (relativePath !== undefined) {
    args.push(relativePath);
  }
  return args;
}

/**
 * `git show <ref>` arguments. The model supplies `ref`, and the show operation runs
 * unconfirmed as a read, so a ref git would parse as an option must never reach
 * it: `--output=<file>` makes `git show` write the diff to any path it names.
 */
export function gitShowArgs(ref: unknown): string[] {
  if (typeof ref !== 'string' || ref.trim() === '' || /[\0\n\r]/.test(ref)) {
    throw new Error(
      'git_read operation "show": ref must be a non-empty ref without control characters',
    );
  }
  if (ref.startsWith('-')) {
    throw new Error(
      `git_read operation "show": ref "${ref}" is not a valid ref (it looks like an option)`,
    );
  }
  return ['show', ref];
}

function parseGitLog(stdout: string): GitLogEntry[] {
  return stdout
    .split('\0')
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const lines = record.replace(/^\n+/, '').split('\n');
      return {
        hash: lines[0] ?? '',
        authorName: lines[1] ?? '',
        authorDate: lines[2] ?? '',
        message: lines.slice(3).join('\n'),
      };
    })
    .filter((entry) => entry.hash !== '');
}

export function formatGitLog(stdout: string): string {
  const entries = parseGitLog(stdout);
  if (!entries.length) return 'No commits.';
  return entries
    .map((entry) => {
      const shortHash = entry.hash.slice(0, 7);
      // The first line of the raw body, matching what this tool has always
      // shown. `%s` would be a differently normalised subject.
      const firstLine = entry.message.split('\n')[0] ?? '';
      const date = entry.authorDate.slice(0, 10);
      return `${shortHash} — ${firstLine} (${entry.authorName}, ${date})`;
    })
    .join('\n');
}

/**
 * A repository with no commits yet is an empty log, not a tool failure.
 *
 * Deliberately narrow: an unknown *explicit* ref must still surface as an
 * error, so "unknown revision" is not matched here — reporting "No commits."
 * for a typo'd branch name would be a tool that lies.
 */
export function isEmptyHistoryError(message: string): boolean {
  return /does not have any commits yet|bad default revision/i.test(message);
}
