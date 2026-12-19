import type { ShellKind } from './shellCommandTokens';

/** bash and pwsh both read a `#` at the start of a word as a comment to the end
 *  of the line, and everything in it is data — quotes included. An apostrophe in
 *  a comment ("the owner's script") must not open a quote this scan never sees
 *  closed: that misaligns every later quote in the file and makes data read as
 *  command position (the forge.sh `who` refusal, 2026-12-19). The word's first
 *  boundary is whitespace or a control operator; a mid-word `#` — `${#var}`,
 *  `x=#abc`, `http://a#b` — is not one and stays data. */
export function opensComment(source: string, index: number): boolean {
  if (source[index] !== '#') return false;
  if (index === 0) return true;
  return /[\s;|&]/u.test(source[index - 1] ?? '');
}

/** Skips a comment the scan has just recognised: everything to the end of the
 *  line is data, so the scanner resumes after the newline. */
function skipComment(source: string, index: number): number {
  const end = source.indexOf('\n', index);
  return end === -1 ? source.length : end;
}

/** pwsh `<# … #>` block comments. The `#` line comment (`opensComment`) is shared by
 *  both shells, but this opener is pwsh-only and only counts at a statement boundary —
 *  at the start, or after a space, `;`, `(` or the `>` that closed the previous block.
 *  Mid-word (`x<#c#>y`) and after a pipe (`a | <#c#>`) are data. Its content is data
 *  too, apostrophes included: `<# a don't #>` must not open a quote this scan never
 *  sees closed (B31, 2026-12-19). Block comments do not nest; the first `#>` closes it. */
export function opensBlockComment(source: string, index: number, shell: ShellKind): boolean {
  if (shell === 'bash') return false;
  if (source[index] !== '<' || source[index + 1] !== '#') return false;
  if (index === 0) return true;
  return /[\s;>(]/u.test(source[index - 1] ?? '');
}

/** Skips a pwsh block comment the scan has just recognised: the content runs to the
 *  `#>` that closes it, and the scan resumes after that. Unterminated: the rest is data. */
function skipBlockComment(source: string, index: number): number {
  const end = source.indexOf('#>', index + 2);
  return end === -1 ? source.length : end + 1;
}

/** Where a comment the scan skips ends, or undefined when this position opens no comment
 *  it should treat as data. A pwsh `<# … #>` block runs to its `#>`; a `#` line comment
 *  runs to the newline. `commentsInert` turns the line-comment skip off for a here-doc
 *  body bash expands and feeds to a program, where `#` is data (B11). Inside a `$()` the
 *  content is a script bash parses, so the caller there passes it false. */
function commentSkipEnd(
  source: string,
  index: number,
  shell: ShellKind,
  commentsInert: boolean,
): number | undefined {
  if (opensBlockComment(source, index, shell)) return skipBlockComment(source, index);
  if (!commentsInert && opensComment(source, index)) return skipComment(source, index);
  return undefined;
}

/** `"$( … )"` inside an open double quote: both shells still run the command
 *  inside it, so the block is extracted even though the quote is open. */
function opensSubstitutionInQuote(quote: string | undefined, char: string, next: string): boolean {
  return quote === '"' && char === '$' && next === '(';
}

/**
 * The quote-aware scan of a raw command line that returns the text inside shell
 * grouping syntax: a `$( … )` substitution in either shell, a bash backtick
 * block, a `{ … }` command group, a pwsh `` `(...) `` group. It parses nothing —
 * statements and redirection targets are `shellCommandParse.ts`, command strings
 * inside a program's arguments are `shellCommandStrings.ts` — it only answers
 * which substrings are themselves commands, so `shellPolicy.ts` can classify
 * each one on its own. Quote state is the whole point: a `{` inside
 * `Write-Output "{ Remove-Item -Recurse }"` is data and opens nothing.
 */
function findBalanced(
  source: string,
  start: number,
  open: string,
  close: string,
  shell: ShellKind,
): { value: string; end: number } | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (shell === 'bash' && char === '\\') escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    const commentEnd = commentSkipEnd(source, index, shell, false);
    if (commentEnd !== undefined) {
      index = commentEnd;
      continue;
    }
    if (char === open) depth += 1;
    if (char === close && --depth === 0)
      return { value: source.slice(start + 1, index), end: index };
  }
  return undefined;
}

function tryUnquotedNestedBlock(
  command: string,
  index: number,
  shell: ShellKind,
): { value: string; end: number } | undefined {
  const char = command[index] ?? '';
  const next = command[index + 1] ?? '';
  // bash: `${VAR}` and `{a,b}` expand words; only `{ cmd; }` groups commands.
  if (shell === 'bash' && char === '{' && !/\s/u.test(next)) return undefined;
  let opener = char;
  let offset = index;
  if (shell !== 'bash' && (char === '$' || char === '`') && next === '(') {
    opener = '(';
    offset = index + 1;
  }
  if (opener !== '{' && opener !== '(') return undefined;
  return findBalanced(command, offset, opener, opener === '{' ? '}' : ')', shell);
}

/** `commentsInert` turns the `#` line-comment skip off, for a here-document body bash
 *  expands and feeds to a program instead of to a shell: there `#` is data, so a line
 *  beginning `# note $(format D:)` still runs its substitution (B11, 2026-12-19). */
export function nestedShellCommands(
  command: string,
  shell: ShellKind,
  commentsInert = false,
): string[] {
  const nested: string[] = [];
  let quote: string | undefined;
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? '';
    const next = command[index + 1] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (opensSubstitutionInQuote(quote, char, next)) {
      // `"$(...)"` still runs its command in both shells.
      const block = findBalanced(command, index + 1, '(', ')', shell);
      if (block) (nested.push(block.value), (index = block.end));
      continue;
    }
    if (shell === 'bash' && char === '`' && quote !== "'") {
      const end = command.indexOf('`', index + 1);
      if (end > index) (nested.push(command.slice(index + 1, end)), (index = end));
      continue;
    }
    if (quote) {
      if (shell === 'bash' && char === '\\') escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    const commentEnd = commentSkipEnd(command, index, shell, commentsInert);
    if (commentEnd !== undefined) {
      index = commentEnd;
      continue;
    }
    const block = tryUnquotedNestedBlock(command, index, shell);
    if (block) {
      nested.push(block.value);
      index = block.end;
    }
  }
  return nested;
}
