/**
 * Which file a read argument names when the argument is not a plain path: a shell
 * glob (`.env*`, `.e[n]v`, `.e{n,x}v`) or a `<rev>:<path>` form (`HEAD:.env`,
 * `:0:.env`). The plain-path matcher in `secretPaths.ts` only sees the text it is
 * given, and `.e*` is not the name of any file, so these spellings used to pass.
 *
 * The question is "could this argument read a secret", not "which file is it":
 * a glob is judged by the literal names the secret list covers (`.env`,
 * `.env.local`, `id_rsa`, `*.pem` …) and by the names already in the folder, so a
 * file that does not exist yet still counts. `cat *.ts` stays free because no
 * covered name ends in `.ts`. Shared with `gitReadTool.ts`, which reads the same
 * `<rev>:<path>` grammar for `git_read`.
 */
import * as fs from 'fs';
import { pathApiFor } from '../util/drivePath';
import { expandUserTokens, matchesSecretPattern } from './secretPaths';

/** Names the secret list is known to cover, so a glob that could match one asks even
 *  when no such file exists yet. Each is still checked through `matchesSecretPattern`,
 *  so a name the list does not cover never counts. */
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

/** One concrete spelling of a glob: each wildcard becomes `fill`, each `[..]` class
 *  its first member (a negated class becomes `x`). `.e[n]v` with `fill` '' is `.env`. */
function sampleName(glob: string, fill: string): string {
  let out = '';
  for (let index = 0; index < glob.length; ) {
    const char = glob[index] ?? '';
    if (char === '*' || char === '?') {
      out += fill;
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

/** Shell name matching for one path segment: `*` and `?` do not cross `/`, and a
 *  leading dot is matched only by a glob that starts with a dot. */
function globMatchesName(glob: string, name: string): boolean {
  if (name.startsWith('.') && !glob.startsWith('.')) return false;
  let source = '';
  for (let index = 0; index < glob.length; ) {
    const char = glob[index] ?? '';
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '[' && glob.indexOf(']', index + 2) > index) {
      const close = glob.indexOf(']', index + 2);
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
function folderNames(folder: string | undefined, home: string, platform: NodeJS.Platform) {
  if (!folder) return [];
  const expanded = expandUserTokens(folder, home);
  if (!pathApiFor(platform).isAbsolute(expanded)) return [];
  try {
    return fs.readdirSync(expanded);
  } catch {
    return [];
  }
}

/**
 * The secret pattern a glob argument could read, or undefined when no spelling of it
 * reaches a secret.
 *
 * `cwd` names the folder the glob is expanded in; `listNames` replaces the folder
 * read (tests inject it). A glob is never excused by the owner's allow list: the
 * allow list names one real file, and a glob names several or unknown ones.
 */
export function globSecretPattern(
  candidate: string,
  patterns: readonly string[],
  options: {
    home: string;
    platform: NodeJS.Platform;
    cwd?: string;
    listNames?: (folder: string) => readonly string[];
  },
): string | undefined {
  const matchOpts = { home: options.home, platform: options.platform, allow: [] as string[] };
  const listed =
    options.listNames ?? ((folder: string) => folderNames(folder, options.home, options.platform));
  const names = [...WITNESS_NAMES, ...patternWitnesses(patterns)];
  for (const alternative of braceAlternatives(candidate)) {
    for (const fill of ['x', '']) {
      const hit = matchesSecretPattern(sampleName(alternative, fill), patterns, matchOpts);
      if (hit) return hit;
    }
    const cut = Math.max(alternative.lastIndexOf('/'), alternative.lastIndexOf('\\'));
    const folder = alternative.slice(0, cut + 1);
    const base = alternative.slice(cut + 1);
    // A wildcard in the folder part names many folders; only the file part is compared.
    if (isGlobToken(folder)) continue;
    const folderNamesList = folder === '' && options.cwd ? listed(options.cwd) : [];
    for (const name of [...names, ...folderNamesList]) {
      if (!globMatchesName(base, name)) continue;
      const hit = matchesSecretPattern(folder + name, patterns, matchOpts);
      if (hit) return hit;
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
