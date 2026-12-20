/**
 * Bash shapes the tokeniser does not keep as units: an assignment whose value
 * is a command substitution (`F=$(ls dir | grep x)`), and a `for … do … done`
 * loop. Both write nothing themselves — what matters is what runs inside them.
 *
 * `shellCommandTokens.ts` does not treat `$( … )` or a loop as a unit, so
 * `F=$(ls ~/dir | grep x)` tokenises as `F=$(ls`, `~/dir`, `|`, `grep`, `x`,
 * and `isReadOnly` in `shellReadOnlyRules.ts` sees a statement whose program is
 * `F=$(ls`. It failed its "every token is an assignment" test, and the owner
 * guard then judged `~/dir` as a write destination — which is how a read-only
 * forensic command over `~/.forge/sessions/` got refused
 * (`docs/FORGE_TOOL_BUGS.md`, the `~/.forge/sessions/` entry).
 *
 * This module does only the text work and hands the judging back, so it does
 * not import `shellReadOnlyRules.ts` and create a cycle. Anything it cannot
 * follow returns `undefined`, and the caller falls through to the write check —
 * today's behaviour, and the safe answer for a shape this pass has not proved
 * read-only.
 */

const ASSIGNMENT_OPENING_SUBSTITUTION = /^[A-Za-z_][A-Za-z0-9_]*=\$\((.*)$/u;

/** The stages of the substitution opened by an assignment's first token, as
 *  token arrays; `undefined` when the statement is not that shape or cannot be
 *  judged (nested substitution, backtick). Two shapes the tokeniser leaves
 *  behind are handled here:
 *
 *  - an UNCLOSED substitution: the tokeniser splits at `|`, so a loop body
 *    arrives as `do F=$(ls dir` + `grep x)`, and the rest of that body is later
 *    statements, each judged on its own;
 *  - a command AFTER the closing paren, which is not an argument to the
 *    substitution (`F=$(ls dir) touch ~/.forge/policy.yaml` writes). Those
 *    tokens come back as a final stage, so the caller judges them too. */
export function substitutedPipelineTokens(tokens: readonly string[]): string[][] | undefined {
  if (tokens.length === 0) return undefined;
  const opened = ASSIGNMENT_OPENING_SUBSTITUTION.exec(tokens[0] ?? '');
  if (!opened) return undefined;
  const body = [opened[1] ?? '', ...tokens.slice(1)];
  // A substitution can be opened more than once in one statement
  // (`F=$(a)$(b)`); this pass judges a single one, so refuse the rest.
  if (body.some((token) => token.includes('$(') || token.includes('`'))) return undefined;
  const closeIndex = body.findIndex((token) => token.includes(')'));
  let inside = body;
  let trailing: string[] = [];
  if (closeIndex >= 0) {
    const token = body[closeIndex];
    const at = token.indexOf(')');
    inside = [...body.slice(0, closeIndex), token.slice(0, at)];
    trailing = [token.slice(at + 1), ...body.slice(closeIndex + 1)].filter(
      (value) => value.length > 0,
    );
  }
  const stages = inside
    .join(' ')
    .split('|')
    .map((stage) => stage.split(/\s+/u).filter((token) => token.length > 0));
  if (trailing.length > 0) stages.push(trailing);
  return stages.length > 0 ? stages : undefined;
}

const LOOP_HEADER = /^for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\b/u;
const CONTROL_PREFIX = new Set(['do', 'if', 'elif', 'then', 'while', 'until']);
const CONTROL_END = new Set(['done', 'fi', 'else', 'break', 'continue']);

/** A `for` loop or `if`/`then` block's header and body markers, which the
 *  tokeniser leaves as their own statements (`do F=$(ls dir` … `done`). */
export function loopMarkerStatement(
  tokens: readonly string[],
  judge: (tokens: readonly string[]) => boolean,
): boolean | undefined {
  if (tokens.length === 1 && CONTROL_END.has(tokens[0] ?? '')) return true;
  if (CONTROL_PREFIX.has(tokens[0] ?? '')) {
    const body = tokens.slice(1);
    return body.length === 0 || judge(body);
  }
  if (tokens[0] === 'for' && LOOP_HEADER.test(tokens.join(' '))) {
    const inIndex = tokens.indexOf('in');
    const items = tokens.slice(inIndex + 1);
    if (items.length === 0) return true;
    const joined = items.join(' ');
    if (!joined.includes('$(') && !joined.includes('`') && !joined.includes('(')) {
      return true;
    }
    if (items[0]?.startsWith('$(')) {
      const stages = substitutedPipelineTokens([`_=${items[0]}`, ...items.slice(1)]);
      if (stages) return stages.every((stage) => stage.length === 0 || judge(stage));
    }
    return undefined;
  }
  return undefined;
}

/** The index just past the quote that starts at `start`, or -1 when it is never
 *  closed. `escapes` says whether a backslash inside swallows the next
 *  character: bash says yes for `"…"` and `$'…'`, no for a plain `'…'`. */
function skipQuoted(text: string, start: number, escapes: boolean): number {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length) {
    if (escapes && text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text[index] === quote) return index + 1;
    index += 1;
  }
  return -1;
}

/** Whether any `)` here sits outside every quote and after no backslash — the
 *  only position where bash reads it as a grammar closer, never as data
 *  (BL-073). A quote that never closes answers true too: nothing past it can be
 *  read, and claiming "no closer" there would be the fail-open side. */
function hasUnquotedCloseParen(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    let quoteStart = -1;
    let escapes = false;
    if (char === "'") {
      quoteStart = index;
    } else if (char === '"') {
      quoteStart = index;
      escapes = true;
    } else if (char === '$' && (text[index + 1] === "'" || text[index + 1] === '"')) {
      quoteStart = index + 1;
      escapes = true;
    }
    if (quoteStart >= 0) {
      const after = skipQuoted(text, quoteStart, escapes);
      if (after < 0) return true;
      index = after;
      continue;
    }
    if (char === ')') return true;
    index += 1;
  }
  return false;
}

/** Whether this raw command holds anything a `)` could close — the fact that
 *  decides whether a token ending in `)` may be read as the close of one
 *  (`closedSubstitutionRemainder`, BL-073). Two answers are true:
 *
 *  - a `$( … )` anywhere, quoted or not, because bash performs a substitution
 *    inside double quotes too, so `F="$(ls | grep x)" touch …` still has a close;
 *  - a `)` outside every quote and after no backslash, because in bash an
 *    unquoted `)` is always a grammar closer — the end of a `$( … )`, of a
 *    process substitution `<( … )` / `>( … )`, of a `case` pattern, of a
 *    subshell — and never an ordinary argument character.
 *
 *  A `)` inside `'…'`, `"…"`, `$'…'` or after a backslash is data, which is the
 *  whole point: `rg -o "(a-b)" ~/.forge/sessions` reaches the close pass as
 *  `rg -o (a-b) …` (the tokeniser strips quotes) and must stay a read, while
 *  `< <(ls x | grep y) touch policy.yaml` must still have its write judged.
 *
 *  Bash strips `\<newline>` before it parses, so `F=$` + newline + `(ls …)`
 *  opens a substitution the text never contained; continuations come out first.
 *  A backtick closes with a backtick, never a `)`, so it is not this question. */
export function commandOpensSubstitution(command: string): boolean {
  const text = command.replace(/\\\r?\n/gu, '');
  return text.includes('$(') || hasUnquotedCloseParen(text);
}

/** The two statements a substitution leaves behind when the tokeniser splits at
 *  `|`: the stage that CLOSES it (`grep x)`) and whatever follows the `)` —
 *  which is a real command, not an argument to the substitution, so
 *  `… | grep x) touch ~/.forge/policy.yaml` writes. Returns the stages to judge,
 *  the second empty when nothing followed the close. `undefined` says "no
 *  closing token here, not this shape". A token ending in a quote (`'x)'`) is an
 *  argument, so it is not treated as a close.
 *
 *  `substitutionSeen` is required, not defaulted: it says whether the command
 *  opened a `$( … )` at all, and a caller that guesses wrong in the permissive
 *  direction turns a read into a refusal (BL-073) or a write into a read.
 *  `commandOpensSubstitution` answers it from the raw command. */
export function closedSubstitutionRemainder(
  tokens: readonly string[],
  substitutionSeen: boolean,
): string[][] | undefined {
  if (tokens.length === 0 || !substitutionSeen) return undefined;
  const at = tokens.findIndex((token) => token.endsWith(')'));
  if (at < 0) return undefined;
  const closer = tokens[at];
  const closeAt = closer.lastIndexOf(')');
  const stage = [...tokens.slice(0, at), closer.slice(0, closeAt)]
    .join(' ')
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  const after = [closer.slice(closeAt + 1), ...tokens.slice(at + 1)].filter(
    (token) => token.length > 0,
  );
  return [stage, after];
}

/**
 * Is this bash statement read-only, for the shapes above? `undefined` says
 * "not one of these shapes, or cannot follow it" — the caller then applies its
 * own write check.
 */
export function judgedBashStatement(
  tokens: readonly string[],
  judge: (tokens: readonly string[]) => boolean,
  substitutionSeen: boolean,
): boolean | undefined {
  const marker = loopMarkerStatement(tokens, judge);
  if (marker !== undefined) return marker;
  const stages = substitutedPipelineTokens(tokens);
  if (stages) return stages.every((stage) => stage.length === 0 || judge(stage));
  const closed = closedSubstitutionRemainder(tokens, substitutionSeen);
  if (closed) return closed.every((stage) => stage.length === 0 || judge(stage));
  return undefined;
}
