/**
 * Which file a read argument names when the argument is not a plain path: a shell
 * glob (`.env*`, `.e[n]v`, `.e{n,x}v`) or a `<rev>:<path>` form (`HEAD:.env`,
 * `:0:.env`). The plain-path matcher in `secretPaths.ts` only sees the text it is
 * given, and `.e*` is not the name of any file, so these spellings used to pass.
 *
 * A glob asks in one of two ways. A glob with a literal tied to a secret name
 * (`.e*`, `.en?`, `.e[n]v`, `*.pem`, `id_rsa*`) asks even when no such file exists
 * yet. A glob made only of wildcards (`*`, `?`, `*.*`) is judged by the folder it
 * runs in: it asks only when a file already there is a secret it matches. So an
 * ordinary `cat *` stays free. Shared with `gitReadTool.ts`, which reads the same
 * `<rev>:<path>` grammar for `git_read`.
 */
import * as fs from 'fs';
import { pathApiFor } from '../util/drivePath';
import { expandUserTokens, matchesSecretPattern } from './secretPaths';
import type { ShellKind } from './shellCommandTokens';

/** Names the secret list is known to cover, so a glob tied to one asks even when no
 *  such file exists yet. Each is still checked through `matchesSecretPattern`, so a
 *  name the list does not cover never counts. */
const WITNESS_NAMES: readonly string[] = [
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.env.test',
  '.env.staging',
  'id_rsa',
  'id_ed25519',
  'key.pem',
  'cert.key',
  'cert.pfx',
  'cert.p12',
  'credentials.json',
  'client_secret.json',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
];

/** Ordinary project file names. A glob that also matches one of these (`*.json`, `*.ts`)
 *  is not tied to a secret name, however its other witnesses line up: it is judged by
 *  the folder listing alone. */
const ORDINARY_NAMES: readonly string[] = [
  'package.json',
  'tsconfig.json',
  'index.ts',
  'README.md',
  'notes.txt',
  'config.yaml',
  'data.csv',
  'app.js',
];

/** A code file (`.ts`, `.js`, `.d.ts`, `.mjs` ...). `src/*.env.ts` names source, not a
 *  dotenv secret, so a name like this never counts as a secret hit. */
const CODE_FILE = /\.[cm]?[jt]sx?$/u;

/** `*`, `?`, or a `[..]` class: the shell reads the token as a pattern. */
export function isGlobToken(token: string): boolean {
  return /[*?[]/u.test(token) || /\{[^{}]*,[^{}]*\}/u.test(token);
}

/** `.e{n,x}v` → `.env`, `.exv`. Nested braces are expanded too. */
function braceAlternatives(token: string): string[] {
  const match = /\{([^{}]*,[^{}]*)\}/u.exec(token);
  if (!match) return [token];
  const body = match[1] ?? '';
  const before = token.slice(0, match.index);
  const after = token.slice(match.index + match[0].length);
  return body.split(',').flatMap((alternative) => braceAlternatives(before + alternative + after));
}

/** One concrete spelling of a glob: each wildcard becomes `x`, each `[..]` class
 *  its first member (a negated class also `x`). `.e[n]v` becomes `.env`. */
function sampleName(glob: string): string {
  let out = '';
  for (let index = 0; index < glob.length; ) {
    const char = glob[index] ?? '';
    if (char === '*' || char === '?') {
      out += 'x';
      index += 1;
      continue;
    }
    const close = char === '[' ? glob.indexOf(']', index + 2) : -1;
    if (close > index) {
      const body = glob.slice(index + 1, close);
      out += body.startsWith('!') || body.startsWith('^') ? 'x' : (body[0] ?? '');
      index = close + 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Shell name matching for one path segment: `*` and `?` do not cross `/`. Under the
 *  bash rule (`dotRule`) a leading wildcard never matches a name starting with a dot;
 *  PowerShell's `*` does match dot-names, so that rule is off for it. */
function globMatchesName(glob: string, name: string, dotRule: boolean): boolean {
  if (dotRule && name.startsWith('.') && !glob.startsWith('.')) return false;
  let source = '';
  for (let index = 0; index < glob.length; ) {
    const char = glob[index] ?? '';
    const close = char === '[' ? glob.indexOf(']', index + 2) : -1;
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (close > index) {
      const body = glob
        .slice(index + 1, close)
        .replace(/^!/u, '^')
        .replace(/\\/gu, '\\\\');
      source += `[${body}]`;
      index = close + 1;
      continue;
    } else source += char.replace(/[.+^${}()|[\]\\]/u, (escaped) => `\\${escaped}`);
    index += 1;
  }
  return new RegExp(`^${source}$`, 'u').test(name);
}

/** A literal that names a file: at least one letter or digit left once the wildcards
 *  are removed. A bare `.` (`*.*`) is in every dot-name, so it does not tie a glob to
 *  a secret name. */
function hasNamingLiteral(glob: string): boolean {
  return /[A-Za-z0-9]/u.test(glob.replace(/[*?[\]!]/gu, ''));
}

/** Witness names the config's own patterns add: a basename-level pattern (`**\/x`,
 *  `*.pem`) gives its name with each wildcard filled; a folder pattern gives nothing
 *  here, because a glob in the working folder cannot name a file inside another. */
function patternWitnesses(patterns: readonly string[]): string[] {
  return patterns.flatMap((pattern) => {
    const bare = pattern.replace(/^\*\*\//u, '');
    if (/[/~$%]|\*\*/u.test(bare)) return [];
    return [bare.replace(/[*?]/gu, 'x')];
  });
}

/** Names in the folder the command runs in. A folder that does not exist (a window
 *  with no folder, a path the agent typed wrong) has no names to offer. */
function folderNames(folder: string, home: string, platform: NodeJS.Platform): string[] {
  const expanded = expandUserTokens(folder, home);
  if (!pathApiFor(platform).isAbsolute(expanded)) return [];
  try {
    return fs.readdirSync(expanded);
  } catch {
    return [];
  }
}

/**
 * The secret pattern a glob argument could read, or undefined when it reads none.
 *
 * `cwd` names the folder the glob is expanded in, and its names are judged as the
 * shell would expand them; `listNames` replaces the folder read (tests inject it). A
 * glob is never excused by the owner's allow list: the allow list names one real
 * file, and a glob names several or unknown ones.
 */
export function globSecretPattern(
  candidate: string,
  patterns: readonly string[],
  options: {
    home: string;
    platform: NodeJS.Platform;
    shell?: ShellKind;
    cwd?: string;
    listNames?: (folder: string) => readonly string[];
  },
): string | undefined {
  const matchOpts = { home: options.home, platform: options.platform, allow: [] as string[] };
  const dotRule = options.shell !== 'pwsh' && options.shell !== 'powershell';
  const listed =
    options.listNames ?? ((dir: string) => folderNames(dir, options.home, options.platform));
  const witnesses = [...WITNESS_NAMES, ...patternWitnesses(patterns)];
  for (const alternative of braceAlternatives(candidate)) {
    const cut = Math.max(alternative.lastIndexOf('/'), alternative.lastIndexOf('\\'));
    const dir = alternative.slice(0, cut + 1);
    const base = alternative.slice(cut + 1);
    // A wildcard folder (`*/.env`) names many folders, so it is spelled out with each
    // wildcard filled and the basename is still judged (`x/.env`). Only the listing
    // is skipped: it reads one folder, and a wildcard folder is not one.
    const dirPrefix = isGlobToken(dir) ? sampleName(dir) : dir;
    // A spelling with each wildcard filled, which may itself be a secret (`~/.ssh/*`).
    const sampled = sampleName(alternative);
    const sampledHit = CODE_FILE.test(sampled)
      ? undefined
      : matchesSecretPattern(sampled, patterns, matchOpts);
    if (sampledHit) return sampledHit;
    // A basename tied to a covered secret name. A glob that also matches an ordinary
    // project name (`*.json`, `*.ts`) is not tied: only the listing can make it a secret.
    const tied =
      hasNamingLiteral(base) &&
      !ORDINARY_NAMES.some((name) => globMatchesName(base, name, dotRule));
    if (tied) {
      for (const name of witnesses) {
        if (!globMatchesName(base, name, dotRule)) continue;
        const hit = matchesSecretPattern(dirPrefix + name, patterns, matchOpts);
        if (hit) return hit;
      }
    }
    // The folder the command runs in: a file already there that the glob matches.
    const inWorkingFolder = /^(?:\.[\\/])?$/u.test(dir);
    if (inWorkingFolder && options.cwd) {
      for (const name of listed(options.cwd)) {
        if (CODE_FILE.test(name) || !globMatchesName(base, name, dotRule)) continue;
        const hit = matchesSecretPattern(dir + name, patterns, matchOpts);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/**
 * The path a `<rev>:<path>` or `:<stage>:<path>` names, or undefined when the text has
 * no colon. `git show :0:.env` prints `.env`: the stage number would match no secret
 * rule (BL-079). Shared by `git_read` and the shell gate, so the two agree on what
 * `HEAD:.env` is.
 */
export function revPathOf(ref: string): string | undefined {
  const colon = ref.indexOf(':');
  if (colon < 0) return undefined;
  const rest = ref.slice(colon + 1);
  const stage = /^\d+:(.+)$/u.exec(rest);
  return stage?.[1] ?? rest;
}
