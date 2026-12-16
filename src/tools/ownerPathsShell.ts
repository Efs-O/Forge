/**
 * The owner-only wall applied to a shell command line: which token of a
 * statement names a write onto Forge's own files, which folder that token
 * resolves against once the `cd`s earlier in the line are applied, and which
 * `>` lands inside an owner-only root.
 *
 * The owner-only shell wall answers two questions:
 * different inputs and different owners. `ownerPaths.ts` answers "is this path
 * owner-only" and knows nothing about how a command line is tokenised; this
 * file answers "does this command line write an owner-only path", and it is the
 * only part of the wall that depends on `shellWritePositions.ts`,
 * `shellReadOnlyRules.ts` and `shellCommandParse.ts`. The path question is still
 * asked of `ownerPaths.ts` and never answered twice here.
 *
 * Importers: `shellPolicy.ts` (the redirect question) and `shellOwnerRule.ts`
 * (the statement and folder questions).
 */
import { directoryChangeFolder, isDirectoryChange } from './shellReadOnlyRules';
import { nonWriteArguments } from './shellWritePositions';
import { expandUserTokens, normalizePathForMatch, tokenPathCandidate } from './secretPaths';
import {
  ownerOnlyWriteTargetFor,
  resolveArgumentTarget,
  type OwnerOnlyHit,
  type OwnerOnlySet,
} from './ownerPaths';
import type { RedirectTarget } from './shellCommandParse';

/**
 * The owner-only target a shell statement names, whole tokens only.
 *
 * Same rule as the secret gate: `git rm -f notes.config.yaml` is not a write to
 * `config.yaml`, and a substring rule would refuse every command that mentions
 * the path inside a longer name. The program token is skipped — `Add-Content` is
 * judged by its arguments, not by itself — and an `NAME=value` argument is a
 * variable assignment, not a path (`env FOO=.forge/config.yaml` changes nothing).
 * `nonWriteArguments` skips copy sources because those are read, and reports an
 * interpreter's inline code position so the code itself is judged below.
 */
export function ownerOnlyStatementTargetFor(
  tokens: readonly string[],
  set: OwnerOnlySet,
  base?: string,
): OwnerOnlyHit | undefined {
  const positions = nonWriteArguments(tokens);
  const decorate = (hit: OwnerOnlyHit, index: number): OwnerOnlyHit =>
    positions.scriptIndex !== undefined && index > positions.scriptIndex
      ? { ...hit, scriptToken: tokens[positions.scriptIndex] }
      : hit;
  for (const [index, token] of tokens.entries()) {
    // Inline `--target-directory=X` / `-Destination:X` carries the destination;
    // judge that extracted value before the NAME=value skip below.
    const forced = positions.forcedTargets.get(index);
    if (forced !== undefined) {
      const hit = ownerOnlyWriteTargetFor(forced, set, base);
      if (hit) return decorate({ ...hit, supplied: forced }, index);
      continue;
    }
    // An interpreter's `-c`/`-e` argument: the code itself can write Forge's
    // own files, so path candidates are extracted from it instead of the token
    // being dropped (2026-12-16 plan, Lane B).
    const code = positions.inlineCode.get(index);
    if (code !== undefined) {
      const hit = ownerOnlyInlineCodeHit(code, set, base, tokens[0] ?? '');
      if (hit) return decorate(hit, index);
      continue;
    }
    if (index === 0 || positions.skip.has(index)) continue;
    // A bare PowerShell flag is not a destination, but a flag
    // can carry one (`Set-Content -Path:<file>`). Only path-shaped colon values
    // are judged here; `-Encoding:utf8` and `-Force:$true` are not paths.
    if (/^-\p{L}/u.test(token)) {
      const colon = token.indexOf(':');
      if (colon === -1) continue;
      const value = token.slice(colon + 1).replace(/^["']+|["']+$/gu, '');
      if (!(/[\\/]/u.test(value) || /^(?:~|\$HOME|\$env:|[A-Za-z]:)/u.test(value))) continue;
      const forced = tokenPathCandidate(value);
      if (!forced || forced.includes('=')) continue;
      const carried = ownerOnlyWriteTargetFor(forced, set, base);
      if (carried) return decorate({ ...carried, supplied: value }, index);
      continue;
    }
    const candidate = tokenPathCandidate(token);
    if (!candidate || candidate.includes('=')) continue;
    const hit = ownerOnlyWriteTargetFor(candidate, set, base);
    if (hit) return decorate(hit, index);
  }
  return undefined;
}

/** Punctuation inline code hangs a path on: the unquoted remainder of a code
 *  string is split on all of these, and on whitespace. */
const CODE_TOKEN_SPLIT = /[\s(){}[\],;+=]/u;
/** The one path segment the component fallback looks for, by name. */
const FORGE_SEGMENT = '.forge';
/** A run of quoted spans counts as one path only when the text between two spans
 *  is nothing but `/`, `\`, whitespace and the closing `)`/`]`/`}` of the call
 *  that wrapped the previous span (`Path('.forge') / 'tmp/x.txt'`,
 *  `Path.home() / '.forge' / 'policy.yaml'`), with at least one slash: a comma
 *  separates arguments (`open('.forge', 'x')`), not path pieces. */
const SPAN_GAP = /^[\\/ )\]}]*[\\/][\\/ )\]}]*$/u;

/** One quoted span of a code string: its bounds and the text inside the quotes.
 *  A Python `r`/`b`/`f` prefix sits outside the quotes, so the text is already
 *  the path. */
interface CodeSpan {
  start: number;
  end: number;
  text: string;
}

/**
 * The path candidates an inline interpreter `-c`/`-e` code string names.
 *
 * Two passes, because code writes a path two ways. A quoted span is ONE candidate
 * and keeps its internal spaces — `r'C:/Users/x office/.forge/policy.yaml'` is one
 * path, not fragments. The unquoted remainder is split on whitespace and
 * `()[]{},;+=`. A run of consecutive quoted spans joined by `/` (with the closing
 * bracket of the call that wrapped a span allowed between them) is reported too:
 * a folder spelled as pieces has no single piece that is a path. Whole candidates
 * only, never a substring of a longer name.
 */
function scanInlineCode(code: string): { candidates: string[]; runs: string[][] } {
  const spans: CodeSpan[] = [];
  let index = 0;
  while (index < code.length) {
    const char = code[index] ?? '';
    if (char !== '"' && char !== "'") {
      index += 1;
      continue;
    }
    let close = index + 1;
    while (close < code.length) {
      if (code[close] === '\\') {
        close += 2; // an escaped character inside the span is not its end
        continue;
      }
      if (code[close] === char) break;
      close += 1;
    }
    if (close >= code.length) break; // unterminated quote: the rest names no span
    spans.push({ start: index, end: close + 1, text: code.slice(index + 1, close) });
    index = close + 1;
  }
  const candidates = spans.map((span) => span.text).filter((text) => text.length > 0);
  let masked = '';
  let cursor = 0;
  for (const span of spans) {
    masked += `${code.slice(cursor, span.start)} `;
    cursor = span.end;
  }
  candidates.push(
    ...masked
      .concat(code.slice(cursor))
      .split(CODE_TOKEN_SPLIT)
      .filter(Boolean)
      .map(stripStringPrefix),
  );
  const runs: string[][] = [];
  let run: CodeSpan[] = [];
  for (const span of spans) {
    const previous = run[run.length - 1];
    if (previous && SPAN_GAP.test(code.slice(previous.end, span.start))) run.push(span);
    else {
      if (run.length > 1) runs.push(run.map((piece) => piece.text));
      run = [span];
    }
  }
  if (run.length > 1) runs.push(run.map((piece) => piece.text));
  return { candidates, runs };
}

/** A Python string prefix that survived into an unquoted candidate: a nested pwsh
 *  pass strips the quote characters, so `r'~/.forge/x'` arrives as `r~/.forge/x`.
 *  Only a prefix immediately followed by a path-start character is stripped, so a
 *  word like `read` stays whole. Quoted spans never carry a prefix: it sits
 *  outside the quotes there. */
function stripStringPrefix(candidate: string): string {
  return candidate.replace(/^(?:rb|br|r|b|f)(?=[~$%/\\]|[A-Za-z]:[\\/])/u, '');
}

/** Does this path carry the `.forge` segment with any further segment after it? */
function namesForgeComponent(value: string): boolean {
  const segments = value.split(/[\\/]/u).filter(Boolean);
  return segments.some(
    (segment, index) => segment === FORGE_SEGMENT && index < segments.length - 1,
  );
}

/** Is this candidate a bare relative path, resolved against the command's cwd?
 *  `~`, `$HOME`, `%USERPROFILE%`, `/…` and `X:…` forms are not: they name a
 *  folder outside the workspace's own reach. */
function isWorkspaceRelativePath(candidate: string): boolean {
  return !/^(?:[~$%]|\/|[A-Za-z]:[\\/])/u.test(candidate.trim());
}

/** The component fallback's hit: the code names a `.forge` folder the root check
 *  did not reach. The root it reports is the `.forge` folder the path itself
 *  spells, because no configured root contains it — that is why the fallback ran. */
function componentHit(
  supplied: string,
  set: OwnerOnlySet,
  base: string | undefined,
  program: string,
): OwnerOnlyHit | undefined {
  const target = resolveArgumentTarget(supplied, set, base);
  if (!target) return undefined;
  const segments = target.split('/');
  const at = segments.lastIndexOf(FORGE_SEGMENT);
  if (at === -1) return undefined;
  return { supplied, target, root: segments.slice(0, at + 1).join('/'), inlineProgram: program };
}

/**
 * The owner-only hit inline interpreter code names, or undefined when nothing in
 * it reaches Forge's own files. Three passes, cheapest first: whole candidates
 * through the same root check every path token gets; then a run of quoted spans
 * spelling a `.forge` folder as pieces; then one candidate whose segments carry
 * `.forge` with more after it — the last two only when the candidate is not
 * workspace-relative, because a bare relative `.forge/tmp/x.txt` resolves against
 * the cwd and is judged by the root check alone.
 */
function ownerOnlyInlineCodeHit(
  code: string,
  set: OwnerOnlySet,
  base: string | undefined,
  program: string,
): OwnerOnlyHit | undefined {
  const { candidates, runs } = scanInlineCode(code);
  for (const candidate of candidates) {
    const path = tokenPathCandidate(candidate);
    if (!path || path.includes('=')) continue;
    const hit = ownerOnlyWriteTargetFor(path, set, base);
    if (hit) return { ...hit, supplied: path, inlineProgram: program };
  }
  // The run pass fails closed: `Path('.forge') / 'tmp/x.txt'` and
  // `Path.home() / '.forge' / 'policy.yaml'` join to the same shape of text, and
  // a run cannot be told apart as workspace-relative or home-anchored, so a run
  // holding a `.forge` segment is refused either way.
  for (const run of runs) {
    const joined = run
      .map((piece) => tokenPathCandidate(piece))
      .filter(Boolean)
      .join('/');
    if (!joined || !namesForgeComponent(joined)) continue;
    const hit = componentHit(joined, set, base, program);
    if (hit) return hit;
  }
  for (const candidate of candidates) {
    const path = tokenPathCandidate(candidate);
    if (!path || path.includes('=')) continue;
    if (isWorkspaceRelativePath(path) || !namesForgeComponent(path)) continue;
    const hit = componentHit(path, set, base, program);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * The directory a statement runs in: the folder the command started in, with
 * every `cd` earlier in the same line applied on top, in order (`cd a && cd b`
 * lands in `a/b`, not in `b` read against the start).
 *
 * `undefined` when the line cannot be followed at all — a `cd` whose folder is
 * built at run time, or a relative `cd` with no folder to resolve it against.
 * That is the fail-closed side: the caller then keeps judging the write where it
 * always judged it, at the start, rather than guessing a folder the command may
 * never have reached.
 */
export function effectiveDirectoryFor(
  statements: readonly (readonly string[])[],
  index: number,
  set: OwnerOnlySet,
  base?: string,
): string | undefined {
  let current = base ?? set.workspaceRoot;
  for (let position = 0; position < index; position += 1) {
    const tokens = statements[position];
    if (!isDirectoryChange(tokens)) continue;
    // `$HOME`, `%USERPROFILE%` and `~` are the home folder whatever the shell
    // does with them, so they are followed; any other variable is not.
    const folder = directoryChangeFolder(tokens);
    // The same things `shellReadOnlyRules.ts` refuses to follow; its helper
    // decides what counts as one folder for both plain and switched forms.
    const dir = expandUserTokens(folder ?? '', set.home);
    if (folder === undefined || !dir || /[$`()%]/u.test(dir)) return undefined;
    const moved = resolveArgumentTarget(dir, set, current);
    if (!moved) return undefined;
    current = moved;
  }
  return current;
}

/** A `>` that lands inside Forge's own files, and how it got there. */
export interface OwnerOnlyRedirect {
  /** The write target, judged from the folder the statement that holds it runs in. */
  hit: OwnerOnlyHit;
  /** The target as the command wrote it, so the refusal can name the write itself. */
  target: string;
  /** True when the write is inside Forge's own files only because a `cd` earlier in the line moved it. That distinction is the whole refusal: the `cd` is what carries a relative `>` into `~/.forge/`. */
  viaCd: boolean;
}

/**
 * The first `>` that lands inside an owner-only root, checked twice because the
 * two answers are two different facts:
 * - against the folder the command started in, which is the ordinary case and
 *   the one the guard has always judged (`echo x > .forge/config.yaml`);
 * - against the folder the `cd`s earlier in the line moved to, which is the case
 *   the guard used to refuse whole commands for. `cd ~/.forge/sessions && ls >
 *   /tmp/out.txt` writes outside Forge's files and was refused as if it wrote
 *   inside them, while `cd ~/.forge/sessions && ls > notes.txt` really does
 *   write inside them and needed a refusal that names the write, not the folder.
 *
 * The start-cwd answer wins when both hold, because that refusal does not need
 * the `cd` explained to it.
 */
export function firstOwnerOnlyRedirect(
  statements: readonly (readonly string[])[],
  redirects: readonly RedirectTarget[],
  set: OwnerOnlySet,
  base?: string,
): OwnerOnlyRedirect | undefined {
  const start = base ?? set.workspaceRoot;
  for (const redirect of redirects) {
    const atStart = ownerOnlyWriteTargetFor(redirect.target, set, start);
    if (atStart) return { hit: atStart, target: redirect.target, viaCd: false };
    if (redirect.statementIndex === 0) continue;
    const moved = effectiveDirectoryFor(statements, redirect.statementIndex, set, start);
    if (!moved || moved === normalizePathForMatch(start ?? '', set.platform)) continue;
    const afterCd = ownerOnlyWriteTargetFor(redirect.target, set, moved);
    if (afterCd) return { hit: afterCd, target: redirect.target, viaCd: true };
  }
  return undefined;
}
